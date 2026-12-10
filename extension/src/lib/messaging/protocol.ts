import type { Settings } from '../settings/schema';
import type {
  Cue,
  LiveLine,
  Notice,
  ProviderRuntimeStatus,
  SessionStats,
  SessionView,
  SettingsView,
  TranslatedCue,
  VideoInfo,
} from '../../types';
import type { TrackCue, TrackSummary } from '../../types';

export type { SettingsView } from '../../types';

export interface ProviderTestResult {
  ok: boolean;
  latencyMs?: number;
  message: string;
}

export interface StartResult {
  ok: boolean;
  error?: string;
}

/** Content script -> service worker. */
export type ContentToBackground =
  | { type: 'content.ready'; video: VideoInfo }
  | { type: 'content.video'; video: VideoInfo }
  | {
      type: 'content.time';
      currentTime: number;
      paused: boolean;
      rate: number;
      generation: number;
    }
  | { type: 'content.seek'; generation: number; currentTime: number }
  | { type: 'content.notice'; notice: Notice }
  | { type: 'track.flush' }
  | { type: 'content.frameGone' }

/** Popup / options -> service worker. */
export type UiToBackground =
  | {
      type: 'session.start';
      tabId: number;
      streamId: string;
      intent: 'live' | 'cached';
      mediaKey?: string;
    }
  | { type: 'session.prepare' }
  | { type: 'session.stop'; tabId?: number }
  | { type: 'session.status' }
  | { type: 'settings.get' }
  | { type: 'settings.update'; settings: Settings; secrets?: Record<string, string> }
  | { type: 'settings.reset' }
  | { type: 'provider.test'; providerId: string; direction: 'translation' | 'asr' }
  | { type: 'cache.clear' }
  | { type: 'track.lookup'; tabId: number }
  | { type: 'track.clear'; mediaKey?: string }
  | { type: 'playback.continue' }
  | { type: 'backlog.summary' }
  | { type: 'diagnostics.get' }
  | { type: 'logs.get' };

export type RuntimeMessage = ContentToBackground | UiToBackground;

/** Service worker -> content script. */
export type BackgroundToContent =
  | {
      type: 'session.started';
      sessionId: string;
      settings: Settings;
      intent: 'live' | 'cached';
    }
  | { type: 'session.stopped' }
  | { type: 'overlay.activate'; settings: Settings }
  | { type: 'overlay.deactivate' }
  | { type: 'subtitles.live'; lines: LiveLine[] }
  | { type: 'subtitles.clear' }
  | { type: 'subtitles.track'; cues: TrackCue[] }
  | { type: 'playback.control'; action: 'pause' | 'resume'; reason: string }
  | { type: 'notice'; notice: Notice }
  | { type: 'settings.updated'; settings: Settings };

export type MessageResponse = StartResult | SettingsView | SessionView | unknown;

export interface FrameAccess {
  frameId: number;
  url?: string;
  origin?: string;
  isTop: boolean;
  permitted: boolean;
  inaccessibleReason?: 'permission' | 'sandbox' | 'error';
}

export interface TrackLookupResult {
  track: TrackSummary;
  mediaKey?: string;
  video?: VideoInfo;
  frames?: FrameAccess[];
  needsFramePermission?: boolean;
  missingOrigins?: string[];
}

export interface DebugCue {
  source: 'cache' | 'live';
  start?: number;
  end?: number;
  src?: string;
  zh?: string;
  pending: boolean;
  visible: boolean;
}

export interface PageProbe {
  frameId: number;
  video?: VideoInfo;
  overlayHost: boolean;
  overlayVisible: boolean;
  currentCue?: DebugCue;
  nativeHidden: boolean;
  visibilityState?: string;
}

export interface SessionDebug {
  intent?: 'live' | 'cached';
  state?: string;
  tabId?: number;
  detail?: string;
  audioActive?: boolean;
  audioLevel?: number;
  asrQueue?: number;
  asrInFlight?: number;
  translateQueue?: number;
  pipeline?: {
    asrQueue: number;
    translateQueue: number;
    asrInFlight: number;
    translateInFlight: number;
    dropped: number;
    spilled: number;
  };
  autoPaused?: boolean;
  userPaused?: boolean;
  captureStartVideoTime?: number;
  timeKnown?: boolean;
  untimed?: boolean;
  captureEpoch?: number;
  capturePaused?: boolean;
  pauseReasons?: string[];
  generation?: number;
  lastSeekFrom?: number;
  lastSeekTo?: number;
  lastAudibleAt?: number;
  audioLevelHistory?: number[];
  captureMode?: 'worklet' | 'script' | 'none';
  lastSegmentAt?: number;
  stats?: SessionStats;
  providers: ProviderRuntimeStatus[];
  track?: TrackSummary;
}

export interface ContentDebug {
  frameId?: number;
  video?: VideoInfo;
  overlayHost: boolean;
  overlayVisible?: boolean;
  cueText?: string;
  currentCue?: DebugCue;
  nativeHidden: boolean;
  visibilityState?: string;
}

export interface OffscreenDebug {
  at?: number;
  streamActive?: boolean;
  processorMode?: 'worklet' | 'script' | 'none';
  lastLevel?: number;
  active: boolean;
  paused: boolean;
  epoch?: number;
  segmentCount: number;
  lastSegmentBytes: number;
  lastT0: number;
  lastT1: number;
  captureContextState?: string;
  playbackContextState?: string;
  trackLabel?: string;
  sampleRate?: number;
  channelCount?: number;
  lastError?: string;
  vad?: VadConfig;
}

export interface DebugSnapshot {
  at: number;
  extensionVersion: string;
  session?: SessionDebug;
  video?: VideoInfo;
  content?: ContentDebug;
  offscreen?: OffscreenDebug;
  track?: TrackSummary;
  mediaKey?: string;
  secrets: Record<string, boolean>;
  logs: unknown[];
  lastError?: string;
  lastWarning?: string;
}

export function sendRuntime<T = unknown>(message: RuntimeMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

export function sendToTab<T = unknown>(
  tabId: number,
  message: BackgroundToContent,
  frameId?: number,
): Promise<T> {
  if (frameId === undefined) {
    return chrome.tabs.sendMessage(tabId, message) as Promise<T>;
  }
  return chrome.tabs.sendMessage(tabId, message, { frameId }) as Promise<T>;
}

/* ------------------------------------------------------------------ */
/* Offscreen <-> service worker port                                   */
/* ------------------------------------------------------------------ */

export interface VadConfig {
  frameMs: number;
  startFrames: number;
  silenceMs: number;
  minSpeechMs: number;
  maxSegmentMs: number;
  preRollMs: number;
  overlapMs?: number;
}

export const DEFAULT_VAD: VadConfig = {
  frameMs: 20,
  startFrames: 3,
  silenceMs: 600,
  minSpeechMs: 400,
  maxSegmentMs: 8000,
  preRollMs: 200,
  overlapMs: 300,
};

export type OffscreenCommand =
  | {
      type: 'capture.start';
      tabId: number;
      streamId: string;
      generation: number;
      vad: VadConfig;
      epoch: number;
    }
  | { type: 'capture.pause' }
  | { type: 'capture.resume'; epoch: number }
  | { type: 'capture.flush' }
  | { type: 'capture.stop' }
  | { type: 'debug.status' }
  | { type: 'capture.generation'; generation: number }
  | { type: 'ping' };

export type OffscreenEvent =
  | { type: 'ready' }
  | { type: 'capture.started'; tabId: number; epoch: number }
  | { type: 'capture.paused'; tabId: number; epoch: number }
  | { type: 'capture.resumed'; tabId: number; epoch: number }
  | { type: 'capture.flushed'; tabId: number; epoch: number; lastSeq: number }
  | { type: 'capture.error'; tabId: number; code: string; message: string }
  | { type: 'capture.ended'; tabId: number }
  | { type: 'debug.status'; data: OffscreenDebug }
  | {
      type: 'audio.segment';
      tabId: number;
      seq: number;
      wavBase64: string;
      t0: number;
      t1: number;
      rms: number;
      generation: number;
      epoch: number;
    }
  | { type: 'audio.level'; tabId: number; rms: number }
  | { type: 'ping' }
  | { type: 'pong' };
