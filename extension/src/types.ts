export type SessionIntent = 'live' | 'cached';
export type Layout = 'bilingual' | 'zh' | 'source' | 'compact';
export type SessionState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'stopping'
  | 'error';

export interface Cue {
  /** Stable within one caption track: start-end-hash(text). */
  id: string;
  start: number;
  end: number;
  text: string;
  lang?: string;
}

export interface TranslatedCue {
  id: string;
  zh: string;
  status: 'ok' | 'pending' | 'failed' | 'source';
  provider?: string;
}

export interface VideoInfo {
  area: number;
  width: number;
  height: number;
  paused: boolean;
  muted?: boolean;
  currentTime: number;
  duration: number;
  title?: string;
  src?: string;
  drm: boolean;
  pageUrl?: string;
  topPageUrl?: string;
  videoIndex?: number;
  ended?: boolean;
}

export interface LiveLine {
  id: string;
  source: string;
  zh: string;
  t0: number;
  t1: number;
  status: 'ok' | 'pending' | 'failed' | 'source';
}

export interface TrackCue {
  id: string;
  start: number;
  end: number;
  src: string;
  zh: string;
  status: 'pending' | 'ok' | 'failed' | 'source';
}

export interface AsrItem {
  seq: number;
  wav: ArrayBuffer;
  t0: number;
  t1: number;
  generation: number;
  controller: AbortController;
  start: number;
  end: number;
  /** False when the cue has no real video timeline and must stay out of the store. */
  persist: boolean;
}

export interface TrackRecord {
  version: 2;
  asrProfile: string;
  timelineVersion: number;
  mediaKey: string;
  pageUrl: string;
  title: string;
  duration: number;
  sourceLang: 'ja';
  targetLang: 'zh-CN';
  promptVersion: number;
  providerModel?: string;
  cues: TrackCue[];
  processedChunks: number[];
  status: 'partial' | 'complete';
  createdAt: number;
  updatedAt: number;
}

export interface TrackSummary {
  found: boolean;
  mediaKey?: string;
  duration?: number;
  cues?: number;
  progress?: number;
  usable?: number;
  status?: TrackRecord['status'];
  updatedAt?: number;
}

export interface SessionStats {
  startedAt: number;
  translatedCues: number;
  asrSegments: number;
  policyFallbacks: number;
  inputTokens: number;
  outputTokens: number;
  lastLatencyMs: number;
  unanchoredCount: number;
  staleSegmentCount: number;
  selfHealedCount: number;
  untimedCount: number;
}

export interface ProviderRuntimeStatus {
  id: string;
  label: string;
  kind: string;
  ok: boolean | null;
  cooldownUntil?: number;
  lastError?: string;
  skippedReason?: string;
}

export interface SessionView {
  active: boolean;
  tabId?: number;
  state: SessionState;
  detail?: string;
  stats?: SessionStats;
  providers: ProviderRuntimeStatus[];
  audioLevel?: number;
  startedAt?: number;
  intent?: SessionIntent;
  track?: TrackSummary;
  autoPaused?: boolean;
  buffering?: boolean;
}

export interface Notice {
  level: 'info' | 'warn' | 'error';
  code: string;
  message: string;
}

export interface SettingsView {
  settings: import('./lib/settings/schema').Settings;
  secrets: Record<string, boolean>;
  session: SessionView;
  version: string;
}
