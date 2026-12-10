import type { LiveLine, VideoInfo } from '../types';
import type { BackgroundToContent, ContentToBackground } from '../lib/messaging/protocol';
import type { Settings } from '../lib/settings/schema';
import { SubtitleOverlay } from './overlay';
import { VideoRegistry } from './video-registry';

const ZERO: VideoInfo = {
  area: 0,
  width: 0,
  height: 0,
  paused: true,
  currentTime: 0,
  duration: 0,
  drm: false,
};

declare global {
  interface Window {
    __freeSubtitleContent?: boolean;
  }
}

if (!window.__freeSubtitleContent) {
  window.__freeSubtitleContent = true;
  init();
}

function init(): void {
  document.querySelectorAll('#free-subtitle-overlay-host').forEach((el) => el.remove());
  let settings: Settings | null = null;
  let sessionStarted = false;
  let intent: 'live' | 'cached' = 'live';
  let frameActive = false;
  let generation = 0;
  let overlay: SubtitleOverlay | null = null;
  let cachedTrack: import('../types').TrackCue[] | null = null;
  let lastPaused = false;

  const registry = new VideoRegistry({
    onChange: (video, info) => {
      if (!sessionStarted) return;
      if (frameActive) {
        generation++;
        overlay?.clear();
        if (video) {
          overlay?.attach(video);
          lastPaused = video.paused;
          showIdlePlaceholder(video);
        } else {
          overlay?.activateFallback();
          showIdlePlaceholder(null);
        }
        if (video) send({ type: 'content.ready', video: info });
        else send({ type: 'content.video', video: ZERO });
      } else if (video) {
        send({ type: 'content.ready', video: info });
      }
    },
    onTime: (info) => {
      if (!sessionStarted || !frameActive) return;
      if (intent === 'live' && info.paused !== lastPaused) {
        lastPaused = info.paused;
        if (info.ended) {
          // Playback finished: the paused tick that follows must not resurrect
          // the "paused" hint.
          overlay?.clearPlaceholder();
        } else if (info.paused) {
          overlay?.showPausedPlaceholder('已暂停，继续播放后生成字幕');
        } else {
          overlay?.clearPlaceholder();
          if (intent === 'live' && info.currentTime >= 0 && !overlay?.hasCueAt(info.currentTime)) {
            overlay?.showPlaceholder('正在生成字幕…', '正在识别，请稍候…', 30_000);
          }
        }
      }
      const video = registry.video;
      send({
        type: 'content.time',
        currentTime: info.currentTime,
        paused: info.paused,
        rate: video?.playbackRate ?? 1,
        generation,
      });
    },
    onSeek: () => {
      if (!sessionStarted || !frameActive) return;
      generation++;
      overlay?.clearLive();
      overlay?.hideBuffer();
      const time = registry.video?.currentTime ?? 0;
      showIdlePlaceholder(registry.video);
      send({ type: 'content.seek', generation, currentTime: time });
    },
    onState: (info) => {
      if (!sessionStarted) return;
      if (frameActive) send({ type: 'content.video', video: info });
      if (overlay && registry.video?.ended) {
        overlay.clearLive();
        overlay.clearPlaceholder();
      }
    },
    onSourceChange: (info) => {
      if (!sessionStarted || !frameActive) return;
      generation++;
      cachedTrack = null;
      overlay?.clear();
      const video = registry.video;
      if (video) {
        overlay?.attach(video);
        lastPaused = video.paused;
      }
      showIdlePlaceholder(video);
      send({ type: 'content.ready', video: info });
    },
  });

  registry.start();

  function send(message: ContentToBackground): void {
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }

  function announce(): void {
    if (!sessionStarted) return;
    const video = registry.video;
    send({ type: 'content.ready', video: video ? registry.info(video) : ZERO });
  }

  function sendTime(): void {
    if (!sessionStarted || !frameActive) return;
    const video = registry.video;
    if (!video) return;
    send({
      type: 'content.time',
      currentTime: video.currentTime,
      paused: video.paused,
      rate: video.playbackRate,
      generation,
    });
  }

  function ensureOverlay(): void {
    if (!settings) return;
    if (!overlay) overlay = new SubtitleOverlay(settings);
    else overlay.setSettings(settings);
    if (cachedTrack) overlay.loadTrack(cachedTrack);
    const video = registry.video;
    if (video) overlay.attach(video);
  }

  /**
   * Single place that decides the idle hint: ended, paused, or "generating"
   * while playing with no cue at the current position. Cached sessions never
   * show hints (they have nothing to generate).
   */
  function showIdlePlaceholder(video: HTMLVideoElement | null): void {
    if (!overlay || intent !== 'live') return;
    if (video?.ended) {
      overlay.showPausedPlaceholder('视频已播完，请拖动进度或重新播放');
      return;
    }
    if (video && video.paused) {
      overlay.showPausedPlaceholder('已暂停，继续播放后生成字幕');
      return;
    }
    if (!video || !overlay.hasCueAt(video.currentTime)) {
      overlay.showPlaceholder('正在生成字幕…', '正在识别，请稍候…', 30_000);
    }
  }

  function activateFrame(nextSettings: Settings): void {
    settings = nextSettings;
    frameActive = true;
    ensureOverlay();
    if (cachedTrack) overlay?.loadTrack(cachedTrack);
    const video = registry.video;
    if (video) {
      overlay?.attach(video);
      lastPaused = video.paused;
      showIdlePlaceholder(video);
      if (intent === 'live' && !video.ended && video.muted) video.muted = false;
      // An ended video must not be replayed here: it would immediately override
      // the "视频已播完" hint shown above.
      if (!video.ended) {
        void video.play().catch(() => {
          overlay?.showNotice('请手动点击视频播放，再重试开始翻译', 6000);
        });
      }
    } else {
      overlay?.activateFallback();
      showIdlePlaceholder(null);
    }
    announce();
    sendTime();
  }

  function deactivateFrame(): void {
    frameActive = false;
    lastPaused = false;
    overlay?.destroy();
    overlay = null;
  }

  chrome.runtime.onMessage.addListener((message: BackgroundToContent) => {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'session.started':
        sessionStarted = true;
        intent = message.intent;
        settings = message.settings;
        generation = 0;
        frameActive = false;
        lastPaused = false;
        overlay?.destroy();
        overlay = null;
        cachedTrack = null;
        registry.rescan();
        announce();
        break;
      case 'session.stopped':
        sessionStarted = false;
        deactivateFrame();
        break;
      case 'overlay.activate':
        activateFrame(message.settings);
        break;
      case 'overlay.deactivate':
        deactivateFrame();
        break;
      case 'subtitles.live':
        overlay?.setLive(message.lines as LiveLine[]);
        break;
      case 'subtitles.track':
        cachedTrack = message.cues;
        overlay?.loadTrack(message.cues);
        break;
      case 'playback.control': {
        const video = registry.video;
        if (message.action === 'pause') {
          if (video) video.pause();
          overlay?.showBuffer(5, () => {
            void chrome.runtime.sendMessage({ type: 'playback.continue' });
          });
        } else {
          overlay?.hideBuffer();
          if (video) void video.play().catch(() => undefined);
        }
        break;
      }
      case 'subtitles.clear':
        overlay?.clearLive();
        break;
      case 'notice':
        overlay?.showNotice(message.notice.message);
        break;
      case 'settings.updated':
        settings = message.settings;
        overlay?.setSettings(message.settings);
        break;
      default:
        break;
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!sessionStarted) return;
    setTimeout(() => {
      registry.rescan();
      announce();
      if (frameActive) overlay?.setVideo(registry.video);
    }, 100);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && sessionStarted) {
      send({ type: 'track.flush' });
      return;
    }
    if (document.visibilityState === 'visible' && sessionStarted) {
      registry.rescan();
      announce();
    }
  });

  window.addEventListener('pagehide', () => {
    if (!sessionStarted) return;
    send({ type: 'track.flush' });
    send({ type: 'content.frameGone' });
  });
}
