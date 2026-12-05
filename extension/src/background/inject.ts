import type { YtCaptionTrack } from '../lib/messaging/protocol';
import { log } from '../lib/log';
import type { VideoInfo } from '../types';
import type { ContentDebug, PageProbe } from '../lib/messaging/protocol';

/** Inject the content script into all frames, falling back to the top frame. */
export async function injectContent(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js'],
    });
    return;
  } catch (err) {
    log('warn', 'inject.all_frames_failed', { tabId, error: String(err) });
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (err) {
    log('error', 'inject.top_frame_failed', { tabId, error: String(err) });
    throw err;
  }
}

/**
 * Read YouTube's player response in the MAIN world. Content scripts are
 * isolated and cannot see page globals, so this must run via scripting.
 */
export async function readYouTubeTracks(tabId: number): Promise<YtCaptionTrack[]> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: ytReader,
    });
    const value = results[0]?.result;
    return Array.isArray(value) ? (value as YtCaptionTrack[]) : [];
  } catch (err) {
    log('warn', 'youtube.reader_failed', { tabId, error: String(err) });
    return [];
  }
}

export interface ProbeVideoResult {
  frameId: number;
  video: VideoInfo;
}

/** Probe all frames for the best visible video without injecting the content script. */
export async function probeVideo(tabId: number): Promise<ProbeVideoResult | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const videos = Array.from(document.querySelectorAll('video'));
        const visible = videos
          .map((video, index) => ({ video, index, rect: video.getBoundingClientRect() }))
          .filter(({ video, rect }) => {
            if (!video.isConnected || rect.width < 80 || rect.height < 45) return false;
            const style = getComputedStyle(video);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
        const best = visible[0];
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
    let best: ProbeVideoResult | null = null;
    for (const result of results) {
      const video = result.result as VideoInfo | null;
      if (!video) continue;
      if (!best || video.area > best.video.area) {
        best = { frameId: result.frameId ?? 0, video };
      }
    }
    return best;
  } catch (err) {
    log('warn', 'video.probe_failed', { tabId, error: String(err) });
    return null;
  }
}

export async function probeDebug(tabId: number): Promise<ContentDebug | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const videos = Array.from(document.querySelectorAll('video'));
        const visible = videos
          .map((video, index) => ({ video, index, rect: video.getBoundingClientRect() }))
          .filter(({ video, rect }) => {
            if (!video.isConnected || rect.width < 80 || rect.height < 45) return false;
            const style = getComputedStyle(video);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
        const best = visible[0];
        const host = document.getElementById('free-subtitle-overlay-host');
        const cueText = host?.shadowRoot?.querySelector('.cue')?.textContent ?? '';
        return {
          video: best
            ? {
                area: Math.round(best.rect.width * best.rect.height),
                width: Math.round(best.rect.width),
                height: Math.round(best.rect.height),
                paused: best.video.paused,
                muted: best.video.muted,
                currentTime: best.video.currentTime,
                duration: Number.isFinite(best.video.duration) ? best.video.duration : 0,
                title: document.title,
                src: best.video.currentSrc || best.video.src || undefined,
                drm: Boolean((best.video as HTMLVideoElement & { mediaKeys?: MediaKeys | null }).mediaKeys),
                pageUrl: location.href,
                videoIndex: best.index,
                ended: best.video.ended,
              }
            : undefined,
          overlayHost: Boolean(host),
          cueText: cueText.slice(0, 400),
          nativeHidden: Boolean(document.getElementById('free-subtitle-native-hide')),
          visibilityState: document.visibilityState,
        } satisfies import('../lib/messaging/protocol').ContentDebug;
      },
    });
    let best: ContentDebug | null = null;
    for (const result of results) {
      const value = result.result as ContentDebug | null;
      if (!value) continue;
      if (!best || (value.video?.area ?? 0) > (best.video?.area ?? 0)) {
        best = { ...value, frameId: result.frameId ?? 0 };
      }
    }
    return best;
  } catch (err) {
    log('warn', 'debug.probe_failed', { tabId, error: String(err) });
    return null;
  }
}

export async function probePage(tabId: number): Promise<PageProbe | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const videos = Array.from(document.querySelectorAll('video'));
        const visible = videos
          .map((video, index) => ({ video, index, rect: video.getBoundingClientRect() }))
          .filter(({ video, rect }) => {
            if (!video.isConnected || rect.width < 80 || rect.height < 45) return false;
            const style = getComputedStyle(video);
            return style.display !== 'none' && style.visibility !== 'hidden';
          })
          .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
        const best = visible[0];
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
          video: best
            ? {
                area: Math.round(best.rect.width * best.rect.height),
                width: Math.round(best.rect.width),
                height: Math.round(best.rect.height),
                paused: best.video.paused,
                muted: best.video.muted,
                currentTime: best.video.currentTime,
                duration: Number.isFinite(best.video.duration) ? best.video.duration : 0,
                title: document.title,
                src: best.video.currentSrc || best.video.src || undefined,
                drm: Boolean((best.video as HTMLVideoElement & { mediaKeys?: MediaKeys | null }).mediaKeys),
                pageUrl: location.href,
                videoIndex: best.index,
                ended: best.video.ended,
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
    let best: PageProbe | null = null;
    for (const result of results) {
      const value = result.result as PageProbe | null;
      if (!value) continue;
      if (!best || (value.video?.area ?? 0) > (best.video?.area ?? 0)) {
        best = { ...value, frameId: result.frameId ?? 0 };
      }
    }
    return best;
  } catch (err) {
    log('warn', 'debug.page_probe_failed', { tabId, error: String(err) });
    return null;
  }
}

/**
 * Self-contained function serialized into the page. Do not reference imports
 * or outer variables here.
 */
function ytReader(): Array<{
  baseUrl: string;
  languageCode: string;
  kind?: string;
  name?: string;
}> {
  try {
    const w = window as unknown as {
      ytInitialPlayerResponse?: unknown;
    };
    let response: unknown = w.ytInitialPlayerResponse;
    const player = document.getElementById('movie_player') as
      | { getPlayerResponse?: () => unknown }
      | null;
    if (player?.getPlayerResponse) {
      try {
        response = player.getPlayerResponse() ?? response;
      } catch {
        // ignore
      }
    }
    const tracks =
      (
        response as
          | {
              captions?: {
                playerCaptionsTracklistRenderer?: {
                  captionTracks?: Array<Record<string, unknown>>;
                };
              };
            }
          | undefined
      )?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];

    return tracks
      .map((track) => {
        const name = track.name as
          | { simpleText?: string; runs?: Array<{ text?: string }> }
          | undefined;
        return {
          baseUrl: String(track.baseUrl ?? ''),
          languageCode: String(track.languageCode ?? ''),
          kind: typeof track.kind === 'string' ? track.kind : undefined,
          name: name?.simpleText ?? name?.runs?.[0]?.text ?? '',
        };
      })
      .filter((track) => Boolean(track.baseUrl));
  } catch {
    return [];
  }
}
