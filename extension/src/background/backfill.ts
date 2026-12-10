import { TranslationService } from '../lib/translate/service';
import { loadSecrets, loadSettings } from '../lib/settings/store';
import { getTrack } from '../lib/track-store';
import { trackWriters } from '../lib/track-writer-registry';
import {
  backlogCounts,
  deleteSegment,
  deleteTranslation,
  listSegments,
  listTranslations,
  pruneExpiredBacklog,
  saveSegment,
  saveTranslation,
  type SegmentJob,
} from '../lib/backlog-store';
import { PROMPT_VERSION } from '../lib/translate/prompt';
import { REALTIME_ASR_PROFILE } from '../lib/asr/realtime';
import { TIMELINE_VERSION } from '../lib/capture-session';
import { log } from '../lib/log';

export const BACKFILL_ALARM = 'fs-backfill';

/** Module-level service so provider health/cooldown survives across ticks. */
let service: TranslationService | null = null;
/** Kept well under the tick budget so one slow call cannot starve the pass. */
const BACKFILL_TIMEOUT_MS = 8_000;

export function refreshBackfillService(): void {
  service = null;
}

async function getService(): Promise<TranslationService> {
  if (!service) {
    const settings = await loadSettings();
    const secrets = await loadSecrets();
    service = new TranslationService(settings, secrets, 'backfill');
  }
  return service;
}

async function expectedTrackParams() {
  const settings = await loadSettings();
  return {
    promptVersion: PROMPT_VERSION,
    providerModel: settings.providers.translation.find(
      (provider) => provider.id === settings.translationProvider,
    )?.model,
    asrProfile: REALTIME_ASR_PROFILE,
    timelineVersion: TIMELINE_VERSION,
  };
}

/**
 * One background pass: translate pending cues first (cheap, lifts coverage),
 * then recognize at most one stored segment. Only touches keys that no live
 * session holds, and never writes through a second writer.
 */
export async function runBackfillTick(budgetMs = 15_000): Promise<{ translated: number; recognized: number }> {
  const deadline = Date.now() + budgetMs;
  await pruneExpiredBacklog();
  const expected = await expectedTrackParams();
  let translated = 0;
  let recognized = 0;

  for (const job of await listTranslations(3)) {
    if (Date.now() > deadline) break;
    if (!providerUsable(await getService())) break;
    if (!trackWriters.claim(job.mediaKey, 'backfill')) continue;
    try {
      const track = await getTrack(job.mediaKey, expected);
      if (!track) {
        // Could be a transient read error or a settings change; keep retrying a
        // few times instead of dropping the work.
        await retryLater(job, job.state);
        continue;
      }
      const cue = track.cues.find((item) => item.id === job.cueId);
      if (!cue || cue.status === 'ok' || cue.zh.trim() !== '') {
        await deleteTranslation(job.mediaKey, job.cueId);
        continue;
      }
      const svc = await getService();
      const hit = await svc.translateText(job.text, [], { timeoutMs: BACKFILL_TIMEOUT_MS });
      if (hit.status === 'ok' && hit.zh.trim() !== '') {
        trackWriters.writer.patchCue(track, job.cueId, { zh: hit.zh, status: 'ok' });
        await trackWriters.writer.flushNow(job.mediaKey);
        await deleteTranslation(job.mediaKey, job.cueId);
        translated++;
      } else {
        await retryLater(job, 'failed');
      }
    } catch (err) {
      log('warn', 'backfill.translate_failed', { mediaKey: job.mediaKey, error: String(err) });
      await retryLater(job, job.state);
    } finally {
      trackWriters.release(job.mediaKey, 'backfill');
    }
  }

  for (const job of await listSegments(5)) {
    if (Date.now() > deadline) break;
    if (!trackWriters.claim(job.mediaKey, 'backfill')) continue;
    try {
      const track = await getTrack(job.mediaKey, expected);
      if (!track) {
        if (job.attempts + 1 >= 3) await deleteSegment(job.mediaKey, job.id);
        else await saveSegmentAttempt(job);
        continue;
      }
      const svc = await getService();
      if (!providerUsable(svc)) {
        continue;
      }
      const result = await svc.transcribe(job.wav, { language: 'ja' });
      if (!result || !result.text.trim()) {
        await deleteSegment(job.mediaKey, job.id);
        continue;
      }
      const src = result.text.trim();
      const cueId = `${job.start.toFixed(2)}-${job.end.toFixed(2)}`;
      // Translate immediately: a recognized-but-untranslated cue would otherwise
      // sit pending forever (the translation queue is only fed on failure).
      const hit = await svc.translateText(src, [], { timeoutMs: BACKFILL_TIMEOUT_MS });
      const ok = hit.status === 'ok' && hit.zh.trim() !== '';
      trackWriters.writer.appendCue(track, {
        id: cueId,
        start: job.start,
        end: job.end,
        src,
        zh: ok ? hit.zh : '',
        status: ok ? 'ok' : 'pending',
      });
      if (!ok) {
        await saveTranslation({
          cueId,
          mediaKey: job.mediaKey,
          text: src,
          start: job.start,
          end: job.end,
          state: 'pending',
          attempts: 0,
          nextAttemptAt: Date.now() + 5_000,
          createdAt: Date.now(),
        });
      }
      // Filled windows no longer count as gaps.
      if (track.gaps?.length) {
        track.gaps = track.gaps.filter(
          (gap) =>
            Math.min(gap.end, job.end) - Math.max(gap.start, job.start) <
            (gap.end - gap.start) * 0.6,
        );
      }
      if (track.endedAt && track.cues.length > 0) track.status = 'complete';
      await trackWriters.writer.flushNow(job.mediaKey);
      await deleteSegment(job.mediaKey, job.id);
      recognized++;
    } catch (err) {
      log('warn', 'backfill.asr_failed', { mediaKey: job.mediaKey, error: String(err) });
    } finally {
      trackWriters.release(job.mediaKey, 'backfill');
    }
  }

  return { translated, recognized };
}

async function retryLater(
  job: { mediaKey: string; cueId: string; text: string; start: number; end: number; attempts: number; state: 'pending' | 'failed'; createdAt: number },
  state: 'pending' | 'failed',
): Promise<void> {
  const attempts = job.attempts + 1;
  if (attempts >= 3) {
    await deleteTranslation(job.mediaKey, job.cueId);
    return;
  }
  await saveTranslation({
    ...job,
    state,
    attempts,
    nextAttemptAt: Date.now() + Math.min(60_000, 2_000 * attempts),
  });
}

async function saveSegmentAttempt(job: SegmentJob): Promise<void> {
  await saveSegment({ ...job, attempts: job.attempts + 1 });
}

/** False when no translation provider can run (missing key / disabled / in cooldown). */
function providerUsable(svc: TranslationService): boolean {
  try {
    const statuses = svc.getProviderStatuses();
    return statuses.some((status) => status.ok !== false && !status.lastError);
  } catch {
    return false;
  }
}

/** Creates the periodic alarm when there is work; clears it when drained. */
export async function syncBackfillAlarm(): Promise<void> {
  const alarms = chrome.alarms;
  if (!alarms) return;
  const counts = await backlogCounts();
  const hasWork = counts.segments + counts.translations > 0;
  const existing = await alarms.get(BACKFILL_ALARM);
  if (hasWork && !existing) {
    await alarms.create(BACKFILL_ALARM, { periodInMinutes: 1 });
  } else if (!hasWork && existing) {
    await alarms.clear(BACKFILL_ALARM);
  }
}

export async function handleBackfillAlarm(): Promise<void> {
  try {
    const result = await runBackfillTick();
    if (result.translated || result.recognized) {
      log('info', 'backfill.tick', result);
    }
  } catch (err) {
    log('warn', 'backfill.tick_failed', { error: String(err) });
  }
  await syncBackfillAlarm();
}
