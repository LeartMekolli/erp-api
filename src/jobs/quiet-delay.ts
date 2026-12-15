/**
 * How long a delayed job that waits for a quiet period should still wait when another event for it arrives at `now`:
 * `quietMs` from now, but never past `firstAt + maxWaitMs`, so a busy subject still gets its turn. Never negative.
 */
export function quietDelay(firstAt: number, now: number, quietMs: number, maxWaitMs: number): number {
  return Math.max(0, Math.min(quietMs, firstAt + maxWaitMs - now));
}
