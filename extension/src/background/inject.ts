import { log } from '../lib/log';
import type { VideoInfo } from '../types';
import type { ContentDebug, FrameAccess, PageProbe } from '../lib/messaging/protocol';

export interface ProbeVideoResult {
  frameId: number;
  video: VideoInfo;
}

interface FrameEntry {
  frameId: number;
  url?: string;
  origin?: string;
  isTop: boolean;
  permitted: boolean;
  inaccessibleReason?: 'permission' | 'sandbox' | 'error';
}

function parseOrigin(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function sameOrigin(a?: string, b?: string): boolean {
  return Boolean(a && b && a === b);
}

/** Enumerate frames and whether this extension may inject into them. */
export async function listFrames(tabId: number): Promise<FrameAccess[]> {
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const raw = await chrome.webNavigation.getAllFrames({ tabId });
    const topFrame = (raw ?? []).find((frame) => frame.frameId === 0);
    const topOrigin = parseOrigin(tab?.url) ?? parseOrigin(topFrame?.url);
    const frames: FrameAccess[] = [];
    for (const frame of raw ?? []) {
      const url = frame.url;
      const origin = parseOrigin(url);
      if (!origin) continue;
      const isTop = frame.frameId === 0;
      const same = sameOrigin(origin, topOrigin);
      let permitted = isTop || same;
      if (!permitted) {
        permitted = await chrome.permissions
          .contains({ origins: [`${origin}/*`] })
          .catch(() => false);
      }
      frames.push({
        frameId: frame.frameId,
        url,
        origin,
        isTop,
        permitted,
        inaccessibleReason: permitted ? undefined : 'permission',
      });
    }
    return frames;
  } catch (err) {
    log('warn', 'frame.list_failed', { tabId, error: String(err) });
    return [];
  }
}

async function probeFrame(tabId: number, frameId: number): Promise<VideoInfo | null> {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: () => {
        const videos = Array.from(document.querySelectorAll('video'));
        const ranked = videos
          .map((video, index) => ({ video, index, rect: video.getBoundingClientRect() }))
          .filter(({ video, rect }) => {
            if (!video.isConnected || rect.width < 40 || rect.height < 30) return false;
            const style = getComputedStyle(video);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .sort((a, b) => {
            const ap = a.video.paused || a.video.ended ? 0 : 1;
            const bp = b.video.paused || b.video.ended ? 0 : 1;
            if (ap !== bp) return bp - ap;
            return b.rect.width * b.rect.height - a.rect.width * a.rect.height;
          });
        const best = ranked[0];
        if (!best) return null;
        const v = best.video;
        return {
          area: Math.round(best.rect.width * best.rect.height),
          width: Math.round(best.rect.width),
          height: Math.round(best.rect.height),
          paused: v.paused,
          muted: v.muted,
          currentTime: v.currentTime,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          title: document.title,
          src: v.currentSrc || v.src || undefined,
          drm: Boolean((v as HTMLVideoElement & { mediaKeys?: MediaKeys | null }).mediaKeys),
          pageUrl: location.href,
          videoIndex: best.index,
          ended: v.ended,
        } satisfies VideoInfo;
      },
    });
    return (result?.result as VideoInfo | null) ?? null;
  } catch (err) {
    log('warn', 'frame.probe_failed', { tabId, frameId, error: String(err) });
    return null;
  }
}

/** Probe only frames the extension can access; never use allFrames as a permission shortcut. */
export async function probeAccessibleFrames(tabId: number): Promise<{
  frames: FrameAccess[];
  video?: ProbeVideoResult;
}> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const frames = await listFrames(tabId);
  const topPageUrl = tab?.url ?? frames.find((frame) => frame.isTop)?.url;
  let best: ProbeVideoResult | null = null;
  for (const frame of frames) {
    if (!frame.permitted) continue;
    const video = await probeFrame(tabId, frame.frameId);
    if (!video) continue;
    video.topPageUrl = topPageUrl;
    if (!best || betterVideo(video, best.video)) {
      best = { frameId: frame.frameId, video };
    }
  }
  return { frames, video: best ?? undefined };
}

function betterVideo(a: VideoInfo, b: VideoInfo): boolean {
  const aPlaying = !a.paused && !a.ended ? 1 : 0;
  const bPlaying = !b.paused && !b.ended ? 1 : 0;
  if (aPlaying !== bPlaying) return aPlaying > bPlaying;
  return a.area > b.area;
}

export async function probeVideo(tabId: number): Promise<ProbeVideoResult | null> {
  try {
    const { video } = await probeAccessibleFrames(tabId);
    return video ?? null;
  } catch (err) {
    log('warn', 'video.probe_failed', { tabId, error: String(err) });
    return null;
  }
}

async function injectFrame(tabId: number, frameId: number): Promise<boolean> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['content.js'],
    });
    return true;
  } catch (err) {
    log('warn', 'frame.inject_failed', { tabId, frameId, error: String(err) });
    return false;
  }
}

/** Inject into accessible frames only. No silent allFrames fallback. */
export async function injectContent(tabId: number): Promise<void> {
  const frames = await listFrames(tabId);
  let injected = 0;
  for (const frame of frames) {
    if (!frame.permitted) continue;
    if (await injectFrame(tabId, frame.frameId)) injected++;
  }
  if (injected === 0) {
    throw new Error('无法注入视频页面：请检查嵌入播放器的访问权限');
  }
}

export async function injectFrameContent(tabId: number, frameId: number): Promise<boolean> {
  return injectFrame(tabId, frameId);
}

export async function probePage(tabId: number): Promise<PageProbe | null> {
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const frames = await listFrames(tabId);
    const topPageUrl = tab?.url ?? frames.find((frame) => frame.isTop)?.url;
    let best: PageProbe | null = null;
    for (const frame of frames) {
      if (!frame.permitted) continue;
      try {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frame.frameId] },
          func: () => {
            const videos = Array.from(document.querySelectorAll('video'));
            const ranked = videos
              .map((video, index) => ({ video, index, rect: video.getBoundingClientRect() }))
              .filter(({ video, rect }) => {
                if (!video.isConnected || rect.width < 40 || rect.height < 30) return false;
                const style = getComputedStyle(video);
                return style.display !== 'none' && style.visibility !== 'hidden';
              })
              .sort((a, b) => {
                const ap = a.video.paused || a.video.ended ? 0 : 1;
                const bp = b.video.paused || b.video.ended ? 0 : 1;
                if (ap !== bp) return bp - ap;
                return b.rect.width * b.rect.height - a.rect.width * a.rect.height;
              });
            const bestVideo = ranked[0];
            const host = document.getElementById('free-subtitle-overlay-host');
            const ds = host?.dataset ?? {};
            const currentCue = ds.fsVisible === '1' && ds.fsSource
              ? {
                  source: (ds.fsSource === 'cache' ? 'cache' : 'live') as 'cache' | 'live',
                  start: ds.fsStart ? Number(ds.fsStart) : undefined,
                  end: ds.fsEnd ? Number(ds.fsEnd) : undefined,
                  src: host?.shadowRoot?.querySelector('.src')?.textContent ?? '',
                  zh: host?.shadowRoot?.querySelector('.zh-text')?.textContent ?? '',
                  pending: ds.fsPending === '1',
                  visible: true,
                }
              : undefined;
            return {
              video: bestVideo
                ? {
                    area: Math.round(bestVideo.rect.width * bestVideo.rect.height),
                    width: Math.round(bestVideo.rect.width),
                    height: Math.round(bestVideo.rect.height),
                    paused: bestVideo.video.paused,
                    muted: bestVideo.video.muted,
                    currentTime: bestVideo.video.currentTime,
                    duration: Number.isFinite(bestVideo.video.duration) ? bestVideo.video.duration : 0,
                    title: document.title,
                    src: bestVideo.video.currentSrc || bestVideo.video.src || undefined,
                    drm: Boolean((bestVideo.video as HTMLVideoElement & { mediaKeys?: MediaKeys | null }).mediaKeys),
                    pageUrl: location.href,
                    videoIndex: bestVideo.index,
                    ended: bestVideo.video.ended,
                  }
                : undefined,
              overlayHost: Boolean(host),
              overlayVisible: ds.fsVisible === '1',
              currentCue,
              nativeHidden: Boolean(document.getElementById('free-subtitle-native-hide')),
              visibilityState: document.visibilityState,
            } satisfies Omit<PageProbe, 'frameId'>;
          },
        });
        const value = result?.result as Omit<PageProbe, 'frameId'> | null;
        if (!value) continue;
        if (value.video) value.video.topPageUrl = topPageUrl;
        const candidate: PageProbe = { ...value, frameId: frame.frameId };
        if (!best || (candidate.video && (!best.video || betterVideo(candidate.video, best.video)))) {
          best = candidate;
        }
      } catch (err) {
        log('warn', 'frame.page_probe_failed', { tabId, frameId: frame.frameId, error: String(err) });
      }
    }
    return best;
  } catch (err) {
    log('warn', 'debug.page_probe_failed', { tabId, error: String(err) });
    return null;
  }
}

export type { ContentDebug };
