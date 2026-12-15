/**
 * Shared jittered-backoff helper (leaf module: imports nothing, so neither
 * mail.ts nor events.ts needs an import cycle to use it).
 *
 * The `random() || 0` guard maps a 0/NaN/undefined roll to 0 instead of
 * propagating NaN into a setTimeout delay.
 */

/** Backoff plus up to 50% random jitter (base backoff itself stays capped by the caller's max). */
export function jitteredBackoff(backoffMs: number, random: () => number = Math.random): number {
  const roll = Math.min(Math.max(random() || 0, 0), 1);
  return backoffMs + roll * backoffMs * 0.5;
}
