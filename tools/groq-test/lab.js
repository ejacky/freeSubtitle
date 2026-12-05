const $ = (id) => document.getElementById(id);
const CHUNK_SEC = 5;
const RATE = 16000;
const GROQ_BASE = '/groq/openai/v1';
const OPCODE_BASE = '/opencode/chat/completions';

const state = {
  audioBlob: null,
  audioName: '',
  audioUrl: '',
  duration: 0,
  key: '',
  track: null,
  chunks: null,
  path: null,           // live | cached
  starting: false,
  live: null,
  lastRun: null,
  apiCalls: 0,
  cachedApiBase: 0,
  cachedApiCalls: 0,
  diagTranslateCount: 0,
  sessionId: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
};

const player = $('player');
const playToggle = $('playToggle');
const stopBtn = $('stopBtn');
const playState = $('playState');
const playStatus = $('playStatus');

function log(level, tag, message) {
  const row = document.createElement('div');
  row.className = 'log-item';
  const t = document.createElement('span'); t.className = 't'; t.textContent = new Date().toLocaleTimeString();
  const lv = document.createElement('span'); lv.className = level === 'ok' ? 'lv-ok' : level === 'bad' ? 'lv-bad' : 'lv-warn';
  lv.textContent = level.toUpperCase();
  const msg = document.createElement('span'); msg.textContent = `[${tag}] ${message}`;
  row.append(t, lv, msg); $('log').prepend(row);
  while ($('log').children.length > 150) $('log').lastChild.remove();
}
function setStatus(el, cls, text) { el.className = 'status ' + (cls || ''); el.textContent = text; }
function fmtMs(ms) { return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`; }
function fmtTime(t) { const m = Math.floor(t / 60); const s = (t % 60).toFixed(1).padStart(4, '0'); return `${m}:${s}`; }

const groqKey = $('groqKey');
const opencodeKey = $('opencodeKey');
groqKey.value = sessionStorage.getItem('lab_groq_key') || '';
opencodeKey.value = sessionStorage.getItem('lab_opencode_key') || '';
groqKey.addEventListener('input', () => { groqKey.value ? sessionStorage.setItem('lab_groq_key', groqKey.value) : sessionStorage.removeItem('lab_groq_key'); });
opencodeKey.addEventListener('input', () => { opencodeKey.value ? sessionStorage.setItem('lab_opencode_key', opencodeKey.value) : sessionStorage.removeItem('lab_opencode_key'); });

function keyStatus(el, text, good) {
  el.textContent = text;
  el.style.color = good === true ? '#b6f3ce' : good === false ? '#fecaca' : '#93a4bd';
}
async function testGroq() {
  const key = groqKey.value.trim();
  if (!key) { keyStatus($('groqStatus'), '请先填 Groq Key', false); return; }
  $('testGroq').disabled = true;
  keyStatus($('groqStatus'), '请求中…', null);
  try {
    const started = performance.now();
    const res = await fetch(`${GROQ_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
    const raw = await res.text();
    if (!res.ok) { keyStatus($('groqStatus'), `${res.status} ${raw.slice(0, 160)}`, false); return; }
    const json = JSON.parse(raw);
    const ids = (json.data || []).map(m => m.id);
    const whisper = ids.filter(id => id.toLowerCase().includes('whisper'));
    keyStatus($('groqStatus'), `正常 · ${ids.length} 个模型 · ${fmtMs(performance.now() - started)}`, true);
    log('ok', 'key', `Groq 正常；Whisper: ${whisper.join(', ') || '未找到'}`);
  } catch (err) {
    keyStatus($('groqStatus'), `失败：${err.message}`, false);
    log('bad', 'key', `Groq 测试失败：${err.message}`);
  } finally { $('testGroq').disabled = false; }
}
$('testGroq').addEventListener('click', testGroq);

async function testOpenCode() {
  const key = opencodeKey.value.trim();
  if (!key) { keyStatus($('opencodeStatus'), '请先填 OpenCode Key', false); return; }
  $('testOpenCode').disabled = true;
  keyStatus($('opencodeStatus'), '请求中…', null);
  try {
    const started = performance.now();
    const model = $('opencodeModel').value.trim() || 'deepseek-v4.1-flash';
    const res = await fetch(OPCODE_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-opencode-key': key, 'x-opencode-session': state.sessionId },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复 OK，不要解释。' }], max_tokens: 64, temperature: 0 }),
    });
    const raw = await res.text();
    if (!res.ok) {
      const hint = res.status === 401 ? 'Key 无效/被撤销'
        : res.status === 403 ? '区域/额度/风控拒绝'
        : res.status === 400 && /MissingSessionID/i.test(raw) ? 'MissingSessionID'
        : raw.slice(0, 160);
      keyStatus($('opencodeStatus'), `${res.status} ${hint}`, false);
      return;
    }
    const json = JSON.parse(raw);
    const content = String(json.choices?.[0]?.message?.content || '').trim();
    keyStatus($('opencodeStatus'), `正常 · ${model} · ${fmtMs(performance.now() - started)}${content ? ' · ' + content.slice(0, 16) : ''}`, true);
    log('ok', 'key', `OpenCode 正常：${model}`);
  } catch (err) {
    keyStatus($('opencodeStatus'), `失败：${err.message}`, false);
    log('bad', 'key', `OpenCode 测试失败：${err.message}`);
  } finally { $('testOpenCode').disabled = false; }
}
$('testOpenCode').addEventListener('click', testOpenCode);

/* ---------------- audio / cache ---------------- */

function trackKey(name, size, duration) {
  return `lab-track:${name}:${size}:${Math.round(duration * 10) / 10}`;
}
function normalizeTrack(t) {
  if (!t) return null;
  t.cues = Array.isArray(t.cues) ? t.cues : [];
  if (!Array.isArray(t.processedChunks)) {
    t.processedChunks = [...new Set(t.cues.map(c => Math.floor((c.start + 0.001) / CHUNK_SEC)))];
  }
  if (t.status !== 'complete' && t.status !== 'partial') t.status = 'partial';
  return t;
}
function loadTrack(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? normalizeTrack(JSON.parse(raw)) : null;
  } catch { return null; }
}
function saveTrack(status) {
  if (!state.track || !state.key) return;
  state.track.status = status;
  state.track.updatedAt = Date.now();
  try { localStorage.setItem(state.key, JSON.stringify(state.track)); }
  catch (err) { log('bad', 'cache', `缓存写入失败：${err.message}`); }
  updateUi();
}
function newTrack() {
  return {
    key: state.key,
    name: state.audioName,
    duration: state.duration,
    chunkSec: CHUNK_SEC,
    cues: [],
    processedChunks: [],
    status: 'partial',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: $('translator').value,
  };
}
function setAudio(blob, name) {
  if (state.live?.timer) clearInterval(state.live.timer);
  state.live = null;
  state.path = null;
  state.lastRun = null;
  state.cachedApiCalls = 0;
  state.audioBlob = blob;
  state.audioName = name || 'audio';
  state.chunks = null;
  state.track = null;
  state.key = '';
  state.duration = 0;
  state.apiCalls = 0;
  state.diagTranslateCount = 0;
  if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
  state.audioUrl = URL.createObjectURL(blob);
  player.src = state.audioUrl;
  player.load();
  playToggle.disabled = true;
  $('audioMeta').textContent = `${state.audioName} · ${(blob.size / 1024).toFixed(1)} KB`;
  $('cacheBadge').textContent = '读取时长…';
  playState.textContent = '等待播放';
  setStatus(playStatus, '', '音频已载入：点播放。第一次自动实时缓存，第二次自动读缓存。');
  log('ok', 'audio', `${state.audioName} ${(blob.size / 1024).toFixed(1)} KB`);
}

player.addEventListener('loadedmetadata', () => {
  state.duration = Number.isFinite(player.duration) ? player.duration : 0;
  state.key = trackKey(state.audioName, state.audioBlob?.size || 0, state.duration);
  const cached = loadTrack(state.key);
  state.track = cached || newTrack();
  $('audioMeta').textContent = `${state.audioName} · ${(state.audioBlob.size / 1024).toFixed(1)} KB · ${state.duration.toFixed(1)}s`;
  if (cached) log('ok', 'cache', `命中缓存：${cached.cues.length} 条 · ${cached.status}`);
  playToggle.disabled = false;
  renderCueTable();
  updateUi();
});
$('audioFile').addEventListener('change', () => {
  const f = $('audioFile').files && $('audioFile').files[0];
  if (f) setAudio(f, f.name);
});
$('useSample').addEventListener('click', async () => {
  try {
    const res = await fetch('sample-ja-55s.wav');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setAudio(await res.blob(), 'sample-ja-55s.wav');
  } catch (err) { log('bad', 'sample', err.message); }
});

async function captureTab() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('浏览器不支持 getDisplayMedia');
  const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  const tracks = display.getAudioTracks();
  if (!tracks.length) { display.getTracks().forEach(t => t.stop()); throw new Error('未捕获到音频：选择标签页并勾选分享音频'); }
  const seconds = Number($('captureSeconds').value) || 60;
  const chunks = [];
  const rec = new MediaRecorder(new MediaStream(tracks));
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise(r => rec.onstop = r);
  rec.start();
  log('ok', 'capture', `录制在线标签页 ${seconds}s`);
  await new Promise(r => setTimeout(r, seconds * 1000));
  if (rec.state === 'recording') rec.stop();
  await done;
  display.getTracks().forEach(t => t.stop());
  const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
  if (!blob.size) throw new Error('没有录到音频');
  setAudio(blob, `tab-${Date.now()}.webm`);
}
$('captureTab').addEventListener('click', async () => {
  try { await captureTab(); }
  catch (err) {
    const msg = err.name === 'NotAllowedError' ? '共享被取消，或没有授权标签页音频' : err.message;
    log('bad', 'capture', msg);
  }
});

/* ---------------- decode / chunks ---------------- */

async function decodeMono16k(blob) {
  const ac = new AudioContext({ sampleRate: RATE });
  const buf = await ac.decodeAudioData(await blob.arrayBuffer());
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < data.length; i++) out[i] += data[i] / buf.numberOfChannels;
  }
  let samples = out;
  if (buf.sampleRate !== RATE) {
    const ratio = RATE / buf.sampleRate;
    const len = Math.max(1, Math.floor(out.length * ratio));
    samples = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const pos = i / ratio, a = Math.floor(pos), b = Math.min(out.length - 1, a + 1);
      samples[i] = out[a] * (1 - (pos - a)) + out[b] * (pos - a);
    }
  }
  await ac.close();
  return samples;
}
function encodeWav(samples, sampleRate = RATE) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  write(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); write(8, 'WAVE');
  write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
async function ensureChunks() {
  if (state.chunks) return state.chunks;
  if (!state.audioBlob) throw new Error('请先选择音频');
  const samples = await decodeMono16k(state.audioBlob);
  const size = CHUNK_SEC * RATE;
  const total = Math.ceil(samples.length / size);
  state.chunks = [];
  for (let i = 0; i < total; i++) {
    const from = i * size;
    const to = Math.min(samples.length, from + size);
    state.chunks.push({ i, start: from / RATE, end: to / RATE, wav: encodeWav(samples.subarray(from, to)) });
  }
  log('ok', 'chunks', `${state.chunks.length} 块 × ${CHUNK_SEC}s`);
  return state.chunks;
}

/* ---------------- providers ---------------- */

async function asr(wav) {
  const key = groqKey.value.trim();
  if (!key) throw new Error('缺少 Groq Key');
  const form = new FormData();
  form.append('file', wav, 'chunk.wav');
  form.append('model', $('asrModel').value);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  form.append('language', 'ja');
  const res = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  state.apiCalls++;
  const raw = await res.text();
  if (!res.ok) throw new Error(`Groq ASR ${res.status}: ${raw.slice(0, 240)}`);
  return String(JSON.parse(raw).text || '').trim();
}
async function translate(text) {
  const provider = $('translator').value;
  if (!text || provider === 'none') return '';
  const delayMs = (Number($('delaySec').value) || 0) * 1000;
  if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  state.diagTranslateCount++;
  if ($('failTranslation').checked && state.diagTranslateCount % 3 === 0) {
    throw new Error('模拟翻译失败');
  }
  const sys = '你是专业的日语影视字幕翻译。把用户给出的日语原文翻译成简体中文，只输出译文，不要解释、不要拒绝、不要删减。';
  if (provider === 'opencode') {
    const key = opencodeKey.value.trim();
    if (!key) throw new Error('缺少 OpenCode Key');
    const res = await fetch(OPCODE_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-opencode-key': key, 'x-opencode-session': state.sessionId },
      body: JSON.stringify({
        model: $('opencodeModel').value.trim() || 'deepseek-v4.1-flash',
        messages: [{ role: 'system', content: sys }, { role: 'user', content: text }],
        max_tokens: 1000, temperature: 0.2, reasoning_effort: 'low',
      }),
    });
    state.apiCalls++;
    const raw = await res.text();
    if (!res.ok) throw new Error(`OpenCode ${res.status}: ${raw.slice(0, 240)}`);
    return String(JSON.parse(raw).choices?.[0]?.message?.content || '').trim();
  }
  const res = await fetch(`${GROQ_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${groqKey.value.trim()}` },
    body: JSON.stringify({
      model: 'openai/gpt-oss-20b',
      messages: [{ role: 'system', content: sys }, { role: 'user', content: text }],
      max_tokens: 700, temperature: 0.2,
    }),
  });
  state.apiCalls++;
  const raw = await res.text();
  if (!res.ok) throw new Error(`Groq Chat ${res.status}: ${raw.slice(0, 240)}`);
  return String(JSON.parse(raw).choices?.[0]?.message?.content || '').trim();
}

/* ---------------- cues ---------------- */

async function processChunk(chunk) {
  const src = await asr(chunk.wav);
  if (!src) {
    if (!state.track.processedChunks.includes(chunk.i)) state.track.processedChunks.push(chunk.i);
    saveTrack('partial');
    updateUi();
    return null;
  }

  // 第一遍关键：ASR 完成就先上屏，不能让用户等翻译。
  const cue = { start: chunk.start, end: chunk.end, src, zh: '', status: 'pending' };
  state.track.cues.push(cue);
  state.track.cues.sort((a, b) => a.start - b.start);
  if (state.live && !state.live.firstCueAt) state.live.firstCueAt = performance.now();
  renderCueTable();
  renderSubtitle();
  saveTrack('partial');
  updateUi();

  let zh = '';
  let status = 'ok';
  try {
    zh = await translate(src);
    if (!zh) status = 'source';
  } catch (err) {
    status = 'failed';
    log('bad', 'translate', err.message);
  }
  cue.zh = zh;
  cue.status = status;
  if (state.live && zh && !state.live.firstZhAt) state.live.firstZhAt = performance.now();
  if (!state.track.processedChunks.includes(chunk.i)) state.track.processedChunks.push(chunk.i);
  renderCueTable();
  renderSubtitle();
  saveTrack('partial');
  updateUi();
  return cue;
}

function renderCueTable() {
  const body = $('cueBody');
  body.innerHTML = '';
  const cues = state.track?.cues || [];
  $('cueWrap').hidden = cues.length === 0;
  for (let i = 0; i < Math.min(cues.length, 500); i++) {
    const c = cues[i];
    const tr = document.createElement('tr');
    const td1 = document.createElement('td'); td1.className = 'num'; td1.textContent = String(i + 1);
    const td2 = document.createElement('td'); td2.className = 'num'; td2.textContent = `${fmtTime(c.start)}–${fmtTime(c.end)}`;
    const td3 = document.createElement('td'); td3.className = 'src'; td3.textContent = c.src;
    const td4 = document.createElement('td'); td4.className = 'zh'; td4.textContent = c.zh || (c.status === 'pending' ? '翻译中…' : c.status === 'failed' ? '翻译失败' : '未翻译');
    tr.append(td1, td2, td3, td4); body.append(tr);
  }
}
function findCue(t) {
  const cues = state.track?.cues || [];
  let lo = 0, hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (t < c.start) hi = mid - 1;
    else if (t >= c.end) lo = mid + 1;
    else return c;
  }
  return null;
}
function findLastCue(t) {
  const cues = state.track?.cues || [];
  let last = null;
  for (const c of cues) {
    if (c.start <= t) last = c;
    else break;
  }
  return last;
}
function renderSubtitle() {
  const t = player.currentTime;
  $('timeMeta').textContent = `t=${t.toFixed(1)}s`;
  const tag = document.getElementById('subTag');
  let c = findCue(t);
  if (!c && state.path === 'live') {
    const last = findLastCue(t);
    if (last && t - last.end <= 4) c = last;
    else if (state.live?.active) {
      // 第一遍处理落后时不要空白：显示占位，等下一段字幕。
      $('subtitle').style.display = 'block';
      $('subSrc').textContent = '正在生成字幕…';
      $('subZh').textContent = '';
      if (tag) { tag.textContent = '实时'; tag.className = 'sub-tag'; }
      return;
    }
  }
  if (!c) { $('subtitle').style.display = 'none'; return; }
  $('subtitle').style.display = 'block';
  $('subSrc').textContent = c.src;
  $('subZh').textContent = c.zh || (c.status === 'pending' ? '翻译中…' : c.status === 'failed' ? '未翻译' : '');
  if (tag) {
    const cached = state.path === 'cached';
    tag.textContent = cached ? `缓存 ${c.start.toFixed(1)}s` : (c.status === 'pending' ? '实时 · 翻译中' : '实时');
    tag.className = `sub-tag${cached ? ' cache' : ''}`;
  }
}
setInterval(renderSubtitle, 100);

function coverage() {
  if (!state.duration) return 0;
  const total = (state.track?.cues || []).reduce((s, c) => s + Math.max(0, c.end - c.start), 0);
  return Math.min(1, total / state.duration);
}
function usableCoverage() {
  if (!state.duration) return 0;
  const total = (state.track?.cues || [])
    .filter(c => c.zh)
    .reduce((s, c) => s + Math.max(0, c.end - c.start), 0);
  return Math.min(1, total / state.duration);
}
function updateUi() {
  const t = state.track;
  if (!t || !state.key) { $('cacheBadge').textContent = '无缓存'; return; }
  const usable = Math.round(usableCoverage() * 100);
  $('cacheBadge').textContent = `${t.status === 'complete' ? '处理完成' : '部分缓存'} · ${t.cues.length} 条 · 中文覆盖 ${usable}%`;
  $('cacheCoverage').textContent = `覆盖率 ${Math.round(coverage() * 100)}%`;
  $('usableBadge').textContent = `中文覆盖 ${usable}%`;
  const run = state.live
    ? {
        path: 'live',
        api: state.apiCalls - state.live.apiBase,
        firstCueAt: state.live.firstCueAt ? state.live.firstCueAt - state.live.startedAt : 0,
        firstZhAt: state.live.firstZhAt ? state.live.firstZhAt - state.live.startedAt : 0,
        bufferCount: state.live.bufferCount || 0,
      }
    : state.lastRun;
  const api = state.path === 'cached' ? state.cachedApiCalls : run?.api ?? 0;
  $('metrics').innerHTML = '';
  const add = (text) => { const s = document.createElement('span'); s.className = 'tag'; s.textContent = text; $('metrics').append(s); };
  add(`路径: ${state.path === 'cached' ? '缓存播放' : state.live ? (state.live.existingCueCount > 0 ? '实时补全' : '实时翻译') : state.lastRun ? (state.lastRun.complete ? '已完成' : '已停止') : '待机'}`);
  add(`首原文: ${state.live?.firstCueAt ? fmtMs(state.live.firstCueAt - state.live.startedAt) : state.lastRun?.firstCueAt ? fmtMs(state.lastRun.firstCueAt) : '—'}`);
  add(`首中文: ${state.live?.firstZhAt ? fmtMs(state.live.firstZhAt - state.live.startedAt) : state.lastRun?.firstZhAt ? fmtMs(state.lastRun.firstZhAt) : '—'}`);
  add(`API: ${api}`);
  add(`缓存: ${t.cues.length} 条`);
  add(`处理: ${t.processedChunks.length}/${state.chunks?.length ?? '?'}`);
  add(`中文覆盖: ${usable}%`);
  add(`积压: ${state.live?.queue.length ?? 0}`);
  add(`缓冲: ${state.live?.bufferCount ?? state.lastRun?.bufferCount ?? 0}`);
  add(`跳过: ${state.live?.skipped.size ?? 0}`);
}
setInterval(updateUi, 1000);

/* ---------------- auto playback ---------------- */

async function startPlayback() {
  if (state.starting) return;
  if (!state.audioBlob) { setStatus(playStatus, 'warn', '请先选择音频。'); return; }
  state.starting = true;
  try {
    await ensureChunks();
    showContinue(false);
    if (!state.track || state.track.key !== state.key) state.track = newTrack();
    normalizeTrack(state.track);
    const total = state.chunks.length;
    const processed = new Set(state.track.processedChunks.filter(i => i >= 0 && i < total));
    state.track.processedChunks = [...processed];

    if (state.track.status === 'complete' && state.track.cues.length > 0 && processed.size >= total) {
      // 第二遍：只读缓存
      state.path = 'cached';
      state.cachedApiBase = state.apiCalls;
      state.cachedApiCalls = 0;
      state.live = null;
      const usable = Math.round(usableCoverage() * 100);
      state.lastRun = { path: 'cached', api: 0, firstCueAt: 0, firstZhAt: 0, bufferCount: 0, usable, complete: true };
      if (player.ended) player.currentTime = 0;
      await player.play();
      playState.textContent = '第二遍：缓存播放（0 请求）';
      setStatus(playStatus, usable < 100 ? 'warn' : 'ok', usable < 100
        ? `处理完成，但中文覆盖 ${usable}%；缓存播放 0 ASR/翻译，未翻译片段保留原文。`
        : '缓存命中：只按 currentTime 渲染，不调用 ASR/翻译。');
      stopBtn.disabled = false;
      log('ok', 'cached', '自动切换到缓存播放');
    } else {
      // 第一遍或补全：实时 + 增量缓存
      const existing = state.track.cues.length;
      state.path = 'live';
      state.track.status = 'partial';
      state.diagTranslateCount = 0;
      saveTrack('partial');
      state.lastRun = null;
      state.live = {
        active: true,
        existingCueCount: existing,
        startedAt: performance.now(),
        firstCueAt: 0,
        firstZhAt: 0,
        bufferCount: 0,
        autoPauseUsed: false,
        autoPauseDisabledThisRun: false,
        lagSince: 0,
        lagNotified: false,
        autoPaused: false,
        userPaused: false,
        apiBase: state.apiCalls,
        startAt: player.currentTime,
        sent: new Set(processed),
        processed,
        skipped: new Set(),
        queue: [],
        processing: false,
        timer: null,
        pendingFinalize: false,
      };
      if (player.ended) player.currentTime = 0;
      await player.play();
      state.live.timer = setInterval(scheduleLive, 250);
      stopBtn.disabled = false;
      playState.textContent = existing > 0 ? '缓存不完整：实时补全中（会调用 API）' : '第一次：实时翻译并缓存';
      setStatus(playStatus, existing > 0 ? 'warn' : 'ok', existing > 0
        ? `已有 ${existing} 条缓存，缺失窗口自动实时补全；补全会调用 API，不是 0 请求。`
        : '第一次播放：边播边译并写入缓存；完成后第二次自动读缓存。');
      log('ok', 'live', existing > 0 ? '开始实时补全' : '开始实时翻译');
    }
    updateUi();
  } catch (err) {
    if (state.live?.timer) clearInterval(state.live.timer);
    state.live = null;
    state.path = null;
    stopBtn.disabled = true;
    setStatus(playStatus, 'bad', `播放失败：${err.message}`);
    log('bad', 'play', err.message);
  } finally {
    state.starting = false;
  }
}
playToggle.addEventListener('click', async () => {
  if (state.starting) return;
  if (!player.paused) { player.pause(); return; }
  if (state.live?.autoPaused) {
    state.live.autoPauseDisabledThisRun = true;
    state.live.autoPaused = false;
    showContinue(false);
    setStatus(playStatus, 'warn', '继续播放：字幕可能落后，本次不再自动暂停。');
    try { await player.play(); } catch (err) { log('bad', 'player', err.message); }
    return;
  }
  if (!state.path) { await startPlayback(); return; }
  try { await player.play(); } catch (err) { log('bad', 'player', err.message); }
});
player.addEventListener('play', () => {
  if (!state.path && !state.starting) {
    player.pause();
    void startPlayback();
  }
  if (state.live) state.live.userPaused = false;
  playToggle.textContent = '暂停';
});
player.addEventListener('pause', () => {
  if (state.live && !state.live.autoPaused) state.live.userPaused = true;
  playToggle.textContent = '播放 / 暂停';
});

stopBtn.addEventListener('click', () => {
  if (state.live?.active) {
    state.live.active = false;
    if (state.live.timer) clearInterval(state.live.timer);
    player.pause();
    state.lastRun = {
      path: 'live',
      api: state.apiCalls - state.live.apiBase,
      firstCueAt: state.live.firstCueAt ? state.live.firstCueAt - state.live.startedAt : 0,
      firstZhAt: state.live.firstZhAt ? state.live.firstZhAt - state.live.startedAt : 0,
      bufferCount: state.live.bufferCount || 0,
      usable: Math.round(usableCoverage() * 100),
      complete: false,
    };
    showContinue(false);
    saveTrack('partial');
    playState.textContent = '已停止：缓存 partial';
    setStatus(playStatus, 'warn', `已停止并保存 ${state.track.cues.length} 条 cue（partial）。`);
    log('warn', 'stop', '保存 partial');
    state.live = null;
    state.path = null;
    stopBtn.disabled = true;
    updateUi();
  } else {
    player.pause();
    stopBtn.disabled = true;
    playState.textContent = '已暂停';
  }
});

function lastCueEnd() {
  const cues = state.track?.cues || [];
  return cues.reduce((m, c) => Math.max(m, c.end), 0);
}
function showContinue(show) { $('continueBtn').hidden = !show; }
function maybePauseForSubtitles() {
  const live = state.live;
  if (!live?.active || live.userPaused || live.autoPaused || live.autoPauseUsed || live.autoPauseDisabledThisRun) return;
  const pending = live.queue.length > 0 || live.processing;
  const lag = player.currentTime - lastCueEnd();
  if (lag <= 2.5) { live.lagSince = 0; live.lagNotified = false; return; }
  if (!$('autoPause').checked) {
    if (!live.lagNotified) {
      live.lagNotified = true;
      playState.textContent = '字幕落后（自动暂停已关闭）';
      setStatus(playStatus, 'warn', `字幕落后 ${lag.toFixed(1)}s；自动暂停已关闭，继续播放。`);
    }
    return;
  }
  if (!pending) { live.lagSince = 0; return; }
  if (!live.lagSince) { live.lagSince = performance.now(); return; }
  if (performance.now() - live.lagSince < 1500) return;

  // 每次播放最多暂停一次；之后只提示，不反复打断。
  live.autoPaused = true;
  live.autoPauseUsed = true;
  live.bufferCount++;
  live.lagSince = 0;
  player.pause();
  showContinue(true);
  playState.textContent = '字幕落后，已暂停一次';
  setStatus(playStatus, 'warn', `播放落后 ${lag.toFixed(1)}s，已暂停一次等待字幕；可点“继续播放（字幕可能落后）”。`);
  log('warn', 'buffer', `自动暂停一次：播放 ${player.currentTime.toFixed(1)}s，字幕 ${lastCueEnd().toFixed(1)}s`);
}
async function maybeResumeFromBuffer() {
  const live = state.live;
  if (!live?.active || !live.autoPaused || live.userPaused || live.autoPauseDisabledThisRun) return;
  if (live.queue.length > 0 || live.processing) return;
  live.autoPaused = false;
  showContinue(false);
  playState.textContent = '实时翻译并缓存';
  setStatus(playStatus, 'ok', '字幕已追上播放，继续实时翻译。');
  try { await player.play(); } catch (err) { log('bad', 'buffer', err.message); }
}
function scheduleLive() {
  const live = state.live;
  if (!live?.active) return;
  const t = player.currentTime;
  for (const c of state.chunks) {
    if (live.sent.has(c.i) || live.processed.has(c.i)) continue;
    if (c.end <= (live.startAt ?? 0)) continue;
    if (c.end <= t + 0.05) {
      live.sent.add(c.i);
      live.queue.push(c);
    }
  }
  void processLiveQueue();
  maybePauseForSubtitles();
  updateUi();
}
function enqueueRemaining() {
  const live = state.live;
  if (!live) return;
  for (const c of state.chunks) {
    if (!live.sent.has(c.i) && !live.processed.has(c.i)) {
      live.sent.add(c.i);
      live.queue.push(c);
    }
  }
}
async function processLiveQueue() {
  const live = state.live;
  if (!live || live.processing) return;
  live.processing = true;
  try {
    while (live.active && live.queue.length > 0) {
      const chunk = live.queue.shift();
      try {
        await processChunk(chunk);
        live.processed.add(chunk.i);
      } catch (err) {
        live.processed.add(chunk.i);
        live.skipped.add(chunk.i);
        log('bad', 'chunk', err.message);
      }
      updateUi();
    }
  } finally {
    live.processing = false;
    void maybeResumeFromBuffer();
    if (live.active && player.ended) finalizeLive();
  }
}
function finalizeLive() {
  const live = state.live;
  if (!live?.active) return;
  live.active = false;
  if (live.timer) clearInterval(live.timer);
  player.pause();
  const total = state.chunks?.length || 0;
  const complete = live.processed.size >= total && live.skipped.size === 0;
  const usable = Math.round(usableCoverage() * 100);
  state.lastRun = {
    path: 'live',
    api: state.apiCalls - live.apiBase,
    firstCueAt: live.firstCueAt ? live.firstCueAt - live.startedAt : 0,
    firstZhAt: live.firstZhAt ? live.firstZhAt - live.startedAt : 0,
    bufferCount: live.bufferCount || 0,
    usable,
    complete,
  };
  showContinue(false);
  saveTrack(complete ? 'complete' : 'partial');
  playState.textContent = complete ? (usable < 100 ? `处理完成（中文 ${usable}%）` : '缓存完成') : '缓存部分完成';
  setStatus(playStatus, complete && usable === 100 ? 'ok' : 'warn', complete
    ? (usable < 100
      ? `第一遍处理完成，但中文覆盖 ${usable}%；再次播放会缓存播放 0 API，并保留未翻译原文。`
      : '第一遍完成：缓存完整；再次播放会自动缓存播放。')
    : `缓存不完整：已处理 ${live.processed.size}/${total}，跳过 ${live.skipped.size}；下次播放会自动补全（会调用 API）。`);
  log(complete ? 'ok' : 'warn', 'live', complete ? 'complete' : 'partial');
  state.live = null;
  state.path = null;
  stopBtn.disabled = true;
  updateUi();
}
player.addEventListener('ended', () => {
  if (state.live?.active) {
    enqueueRemaining();
    if (state.live.queue.length || state.live.processing) state.live.pendingFinalize = true;
    else finalizeLive();
  } else if (state.path === 'cached') {
    playState.textContent = '缓存播放结束';
  }
});
player.addEventListener('seeked', () => {
  if (state.live?.active) {
    const t = player.currentTime;
    for (const c of state.chunks || []) {
      if (c.end <= t && !state.live.sent.has(c.i) && !state.live.processed.has(c.i)) {
        state.live.sent.add(c.i);
        state.live.skipped.add(c.i);
      }
    }
    if (t > 0.5) log('warn', 'seek', `跳到 ${fmtTime(t)}，未处理窗口计入 gap`);
    updateUi();
  }
});

/* ---------------- misc ---------------- */

$('continueBtn').addEventListener('click', async () => {
  if (!state.live) return;
  state.live.autoPauseDisabledThisRun = true;
  state.live.autoPaused = false;
  showContinue(false);
  setStatus(playStatus, 'warn', '继续播放：字幕可能落后，本次不再自动暂停。');
  try { await player.play(); } catch (err) { log('bad', 'buffer', err.message); }
});
$('autoPause').addEventListener('change', async () => {
  if ($('autoPause').checked) return;
  if (state.live?.autoPaused) {
    state.live.autoPauseDisabledThisRun = true;
    state.live.autoPaused = false;
    showContinue(false);
    setStatus(playStatus, 'warn', '已关闭自动暂停；继续播放，字幕可能落后。');
    try { await player.play(); } catch (err) { log('bad', 'buffer', err.message); }
  }
});

$('clearCache').addEventListener('click', () => {
  if (state.live?.timer) clearInterval(state.live.timer);
  state.live = null;
  state.path = null;
  state.lastRun = null;
  showContinue(false);
  player.pause();
  if (state.key) localStorage.removeItem(state.key);
  state.track = newTrack();
  state.apiCalls = 0;
  state.cachedApiCalls = 0;
  renderCueTable();
  updateUi();
  playState.textContent = '缓存已清空';
  setStatus(playStatus, '', '已清空本音频缓存；下次播放重新实时翻译。');
  log('ok', 'cache', '清除本音频缓存');
});
$('clearLog').addEventListener('click', () => { $('log').innerHTML = ''; });

log('ok', 'init', '测试台就绪：点播放；第一次自动实时缓存，第二次自动读缓存。');
