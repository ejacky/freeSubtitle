/** Minimum time (ms) one translation provider gets before the chain falls through. */
export const MIN_PROVIDER_BUDGET_MS = 5_000;

/** Total per-line budget for a live translation (all providers included). */
export const LIVE_TRANSLATE_TIMEOUT_MS = 10_000;

/**
 * Splits the remaining request budget among the providers still to be tried.
 *
 * Each fallback is reserved a floor (`MIN_PROVIDER_BUDGET_MS`, reduced
 * proportionally when the whole budget is smaller), so one slow provider cannot
 * starve the next one — the old even split gave DeepL 2.5s out of a 5s live
 * budget and aborted healthy requests.
 */
export function providerShare(
  remainingMs: number,
  chainLength: number,
  index: number,
): number {
  if (chainLength <= 0) return Math.max(0, remainingMs);
  const left = Math.max(0, remainingMs);
  const fallbacks = Math.max(0, chainLength - index - 1);
  // When the whole budget is smaller than the floor (short callers, tests),
  // split it evenly instead of letting the reservation consume everything.
  const floor = Math.min(MIN_PROVIDER_BUDGET_MS, Math.floor(left / (fallbacks + 1)));
  const reserved = fallbacks * floor;
  return Math.max(0, Math.min(left, Math.max(floor, left - reserved)));
}
