import { OffscreenManager } from './offscreen-manager';
import { SessionManager } from './session-manager';
import { probeAccessibleFrames, probePage, probeVideo } from './inject';
import { testProvider } from './provider-test';
import { resetSettingsAndSession } from './settings-actions';
import { clearCache } from '../lib/translate/cache';
import { clearTracks, deleteTrack, getTrack, summary } from '../lib/track-store';
import { mediaKeyFor } from '../lib/media-key';
import { getLogs } from '../lib/log';
import {
  loadSecrets,
  loadSettings,
  resetSettings,
  restrictStorageAccess,
  saveSecrets,
  saveSettings,
  secretsPresence,
} from '../lib/settings/store';
import type { Settings } from '../lib/settings/schema';
import type { Secrets } from '../lib/settings/store';
import type { RuntimeMessage } from '../lib/messaging/protocol';
import type { DebugSnapshot } from '../lib/messaging/protocol';
import type { SettingsView } from '../types';
import { log } from '../lib/log';
import { PROMPT_VERSION } from '../lib/translate/prompt';
import { REALTIME_ASR_PROFILE } from '../lib/asr/realtime';
import { TIMELINE_VERSION } from '../lib/capture-session';
import { trackWriters } from '../lib/track-writer-registry';
import { backlogCounts, clearBacklog } from '../lib/backlog-store';
import {
  BACKFILL_ALARM,
  handleBackfillAlarm,
  refreshBackfillService,
  syncBackfillAlarm,
} from './backfill';

const offscreen = new OffscreenManager();
const sessions = new SessionManager(offscreen);

let settingsCache: Settings | null = null;
let secretsCache: Secrets | null = null;
let initPromise: Promise<void> | null = null;

async function ensureInit(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await restrictStorageAccess();
      settingsCache = await loadSettings();
      secretsCache = await loadSecrets();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

async function getSettings(force = false): Promise<Settings> {
  await ensureInit();
  if (force || !settingsCache) settingsCache = await loadSettings();
  return settingsCache;
}

async function getSecrets(force = false): Promise<Secrets> {
  await ensureInit();
  if (force || !secretsCache) secretsCache = await loadSecrets();
  return secretsCache;
}

function fail(error: unknown): { ok: false; error: string } {
  return { ok: false, error: String(error instanceof Error ? error.message : error) };
}

async function handleMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  await ensureInit();

  switch (message?.type) {
    case 'session.start': {
      const settings = await getSettings();
      const secrets = await getSecrets();
      if (!settings.privacy.consentAccepted) {
        return { ok: false, error: '请先在设置中确认隐私说明' };
      }
      return sessions.start(
        message.tabId,
        message.streamId,
        message.intent,
        settings,
        secrets,
        message.mediaKey,
      );
    }
    case 'session.prepare':
      await sessions.prepare();
      return { ok: true };
    case 'session.stop':
      await sessions.stop(message.tabId);
      void syncBackfillAlarm();
      return { ok: true };
    case 'session.status':
      return sessions.view(await getSettings(), await getSecrets());
    case 'settings.get': {
      const settings = await getSettings(true);
      const secretFlags = await secretsPresence();
      const view: SettingsView = {
        settings,
        secrets: secretFlags,
        session: sessions.view(settings, await getSecrets()),
        version: chrome.runtime.getManifest().version,
      };
      return view;
    }
    case 'settings.update': {
      const previous = settingsCache;
      await saveSettings(message.settings);
      if (message.secrets && Object.keys(message.secrets).length > 0) {
        const existing = await loadSecrets();
        await saveSecrets({ ...existing, ...message.secrets });
      }
      settingsCache = await loadSettings();
      secretsCache = await loadSecrets();
      const providerChanged =
        previous !== null &&
        previous !== undefined &&
        previous.translationProvider !== settingsCache.translationProvider;
      const restartRequired = Boolean(providerChanged && sessions.activeTabId !== undefined);
      if (restartRequired) await sessions.stop();
      sessions.applySettings(settingsCache, secretsCache);
      refreshBackfillService();
      return { ok: true, settings: settingsCache, restartRequired };
    }
    case 'settings.reset': {
      secretsCache = await loadSecrets();
      settingsCache = await resetSettingsAndSession({
        activeTabId: sessions.activeTabId,
        stop: () => sessions.stop(),
        reset: resetSettings,
        apply: (settings, secrets) => sessions.applySettings(settings, secrets),
        secrets: secretsCache,
      });
      return { ok: true, settings: settingsCache };
    }
    case 'provider.test': {
      const settings = await getSettings(true);
      const secrets = await getSecrets(true);
      return testProvider(settings, secrets, message.providerId, message.direction);
    }
    case 'cache.clear':
      await sessions.stop();
      trackWriters.bumpClearGeneration();
      await clearCache();
      await clearTracks();
      await clearBacklog();
      void syncBackfillAlarm();
      return { ok: true };
    case 'track.lookup': {
      const settings = await getSettings(true);
      const { frames, video } = await probeAccessibleFrames(message.tabId);
      const missingOrigins = [...new Set(
        frames
          .filter((frame) => !frame.permitted && frame.origin)
          .map((frame) => frame.origin!),
      )];
      if (!video) {
        return {
          track: { found: false },
          frames,
          needsFramePermission: missingOrigins.length > 0,
          missingOrigins,
        };
      }
      const mediaKey = await mediaKeyFor(video.video);
      const providerModel = settings.providers.translation.find(
        (provider) => provider.id === settings.translationProvider,
      )?.model;
      const track = await getTrack(mediaKey, {
        promptVersion: PROMPT_VERSION,
        providerModel,
        asrProfile: REALTIME_ASR_PROFILE,
        timelineVersion: TIMELINE_VERSION,
      });
      return {
        track: summary(track),
        mediaKey,
        video: video.video,
        frames,
        needsFramePermission: false,
        missingOrigins,
      };
    }
    case 'track.clear': {
      await sessions.stop();
      trackWriters.bumpClearGeneration(message.mediaKey);
      if (message.mediaKey) await deleteTrack(message.mediaKey);
      else await clearTracks();
      await clearBacklog(message.mediaKey);
      return { ok: true };
    }
    case 'playback.continue':
      sessions.continuePlayback();
      return { ok: true };
    case 'backlog.summary':
      return backlogCounts();
    case 'diagnostics.get': {
      const settings = await getSettings(true);
      const secrets = await getSecrets(true);
      const sessionTabId = sessions.activeTabId;
      const page = sessionTabId !== undefined ? await probePage(sessionTabId) : null;
      const mediaKey = page?.video ? await mediaKeyFor(page.video) : undefined;
      const track = mediaKey ? await getTrack(mediaKey) : null;
      offscreen.requestDebug();
      const logs = getLogs();
      const lastError = [...logs].reverse().find((entry) => entry.level === 'error');
      const lastWarning = [...logs].reverse().find((entry) => entry.level === 'warn' && entry.event !== 'seek');
      const session = sessions.debugSnapshot();
      if (session && offscreen.lastDebug?.processorMode) {
        session.captureMode = offscreen.lastDebug.processorMode;
      }
      const snapshot: DebugSnapshot = {
        at: Date.now(),
        extensionVersion: chrome.runtime.getManifest().version,
        session,
        video: page?.video,
        content: page ?? undefined,
        offscreen: offscreen.lastDebug,
        track: summary(track),
        mediaKey,
        secrets: await secretsPresence(),
        logs: [...logs],
        lastError: lastError ? `${lastError.event}: ${JSON.stringify(lastError.data ?? {})}` : undefined,
        lastWarning: lastWarning ? `${lastWarning.event}: ${JSON.stringify(lastWarning.data ?? {})}` : undefined,
      };
      return snapshot;
    }
    case 'logs.get':
      return { logs: getLogs() };

    case 'track.flush':
      await sessions.flushTrack(sender.tab?.id);
      return { ok: true };

    case 'content.frameGone':
      sessions.frameGone(sender.tab?.id, sender.frameId ?? 0);
      return { ok: true };

    case 'content.ready':
    case 'content.video':
    case 'content.time':
    case 'content.seek':
    case 'content.notice':
      sessions.handleContentMessage(message, sender);
      return { ok: true };

    default:
      return { ok: false, error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message as RuntimeMessage, sender)
    .then((response) => sendResponse(response))
    .catch((err) => {
      log('error', 'message.failed', { type: (message as { type?: string })?.type, error: String(err) });
      sendResponse(fail(err));
    });
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen') return;
  offscreen.attach(port);
});

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureInit();
    // Persist defaults on first install, but never overwrite existing settings.
    const stored = await chrome.storage.local.get('settings');
    if (!stored.settings) await saveSettings(settingsCache!);
    void chrome.action.setBadgeText({ text: '' });
    void chrome.runtime.openOptionsPage();
    void syncBackfillAlarm();
  })();
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === BACKFILL_ALARM) void handleBackfillAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureInit().then(() => syncBackfillAlarm());
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void sessions.stop(tabId);
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) return;
  void sessions.handleFrameCommitted(details.tabId, details.frameId, details.url);
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-translation') return;
  void (async () => {
    if (sessions.activeTabId !== undefined) {
      await sessions.stop();
      return;
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const settings = await getSettings();
    const secrets = await getSecrets();
    if (!settings.privacy.consentAccepted) return;
    let streamId = '';
    {
      await sessions.prepare().catch((err) => {
        log('warn', 'command.prepare_failed', { error: String(err) });
      });
      streamId = await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
          const error = chrome.runtime.lastError;
          if (error || !id) reject(new Error(error?.message ?? '无法捕获当前标签页音频'));
          else resolve(id);
        });
      }).catch((err) => {
        log('warn', 'command.capture_failed', { error: String(err) });
        return '';
      });
      if (!streamId) return;
    }
    await sessions.start(tab.id, streamId, 'live', settings, secrets);
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // A full navigation destroys the injected content script. For YouTube SPA
  // navigation, tabs.onUpdated usually only reports a title change; the content
  // script handles yt-navigate-finish itself.
  if (changeInfo.status === 'loading' && sessions.activeTabId === tabId) {
    void sessions.stop(tabId);
  }
});

// Fallback initialization for the first service-worker wake-up.
void ensureInit();
