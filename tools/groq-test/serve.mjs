import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] || 8791);
const OPENCODE_URL = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const GROQ_ORIGIN = 'https://api.groq.com';
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8',
};

function json(res, status, value, extra = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readBodyBuffer(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleGroq(req, res, upstreamPath) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (upstreamPath === '/health') {
    return json(res, 200, {
      ok: true,
      endpoint: `${GROQ_ORIGIN}/openai/v1`,
      proxy: process.env.HTTPS_PROXY || process.env.https_proxy || '(direct)',
      node_env_proxy: process.env.NODE_USE_ENV_PROXY === '1',
    });
  }

  const key = String(req.headers.authorization || '').trim();
  if (!key) return json(res, 400, { error: 'missing Authorization header' });

  let body;
  try {
    body = await readBodyBuffer(req);
  } catch (err) {
    return json(res, 413, { error: String(err.message || err) });
  }

  const headers = { Authorization: key };
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];

  const upstreamUrl = `${GROQ_ORIGIN}${upstreamPath}`;
  try {
    const started = Date.now();
    const upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: body.length > 0 ? body : undefined,
      signal: AbortSignal.timeout(120000),
    });
    const out = Buffer.from(await upstream.arrayBuffer());
    console.log(
      `[groq] ${upstream.status} ${req.method} ${upstreamPath} bytes=${out.length} ms=${Date.now() - started}`,
    );
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'x-groq-upstream-status': String(upstream.status),
      'Cache-Control': 'no-store',
    });
    res.end(out);
  } catch (err) {
    console.error('[groq] proxy error', err);
    json(res, 502, {
      error: `Groq relay failed: ${String(err instanceof Error ? err.message : err)}`,
      hint: '需要代理时用 NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7897 node serve.mjs 8791 启动',
    });
  }
}

async function handleOpenCode(req, res) {
  if (req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      endpoint: OPENCODE_URL,
      note: 'POST /opencode/chat/completions with x-opencode-key and x-opencode-session',
      proxy: process.env.HTTPS_PROXY || process.env.https_proxy || '(direct)',
      node_env_proxy: process.env.NODE_USE_ENV_PROXY === '1',
    });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });

  const key = String(req.headers['x-opencode-key'] || '').trim();
  const session = String(req.headers['x-opencode-session'] || '').trim() || randomUUID();
  if (!key) return json(res, 400, { error: 'missing x-opencode-key header' });

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return json(res, 413, { error: String(err.message || err) });
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(res, 400, { error: 'request body must be JSON' });
  }
  if (!parsed || typeof parsed.model !== 'string' || !Array.isArray(parsed.messages)) {
    return json(res, 400, { error: 'model and messages are required' });
  }

  try {
    const upstream = await fetch(OPENCODE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'x-opencode-session': session,
      },
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(60000),
    });
    const text = await upstream.text();
    console.log(`[opencode] ${upstream.status} model=${parsed.model} session=${session.slice(0, 8)} bytes=${text.length}`);
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'x-opencode-upstream-status': String(upstream.status),
      'Cache-Control': 'no-store',
    });
    res.end(text);
  } catch (err) {
    console.error('[opencode] proxy error', err);
    json(res, 502, {
      error: `OpenCode relay failed: ${String(err instanceof Error ? err.message : err)}`,
      hint: '需要代理时用 NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7897 node serve.mjs 8791 启动',
    });
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/opencode/health' || url.pathname === '/opencode/chat/completions') {
    return handleOpenCode(req, res);
  }
  if (url.pathname === '/groq/health' || url.pathname.startsWith('/groq/')) {
    const upstreamPath = url.pathname === '/groq/health'
      ? '/health'
      : url.pathname.replace(/^\/groq/, '');
    return handleGroq(req, res, upstreamPath);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('method not allowed'); return;
  }
  const name = url.pathname === '/' ? '/lab.html' : url.pathname;
  const file = path.join(root, path.normalize(name).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(root)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`Groq/OpenCode test page: http://127.0.0.1:${port}`);
  console.log(`OpenCode relay: POST http://127.0.0.1:${port}/opencode/chat/completions`);
  console.log(`Groq relay: http://127.0.0.1:${port}/groq/openai/v1/...`);
  console.log(`Proxy: ${process.env.HTTPS_PROXY || process.env.https_proxy || '(direct)'} (NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY || '0'})`);
});
