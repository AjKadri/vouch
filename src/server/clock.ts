// The money clock. Pure functions: no I/O, no Date.now().

export const SLICES = 10;
export const BOND_CKB = 10;
export const SLICE_CKB = 1;

export type PayEvery = 'minute' | '10s';
export const INTERVAL_MS: Record<PayEvery, number> = { minute: 60_000, '10s': 10_000 };

/** Slice n (1-based) is due n full intervals after the window closes. */
export function sliceDueAt(closesAt: number, everyMs: number, n: number): number {
  return closesAt + n * everyMs;
}

/** How many slices are due after `elapsedMs` of lateness. Whole intervals only, capped at the bond. */
export function slicesDue(elapsedMs: number, everyMs: number): number {
  if (elapsedMs <= 0) return 0;
  return Math.min(SLICES, Math.floor(elapsedMs / everyMs));
}

/** Time from the window closing until the last slice is due. */
export function bondPeriodMs(everyMs: number): number {
  return SLICES * everyMs;
}
