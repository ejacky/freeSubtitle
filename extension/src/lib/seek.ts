/** Same-position seek events (player duplicates, no-op scrubs) should not reset ASR. */
export function isNoopSeek(from: number, to: number, epsilon = 0.2): boolean {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  return Math.abs(to - from) < epsilon;
}
