// The money clock. Pure functions: no I/O, no Date.now().

export const SLICES = 10;
export const BOND_CKB = 10;
export const SLICE_CKB = 1;

export type PayEvery = 'minute' | '10s';
export const INTERVAL_MS: Record<PayEvery, number> = { minute: 60_000, '10s': 10_000 };

/** The customer can answer an "I'm here" until at least this long after the window closes, on both pay settings. */
export const ANSWER_AFTER_CLOSE_MS = 10 * 60_000;

/** The room a job needs after its window closes: to pay every slice, and to leave the customer their time to answer. */
export function afterCloseMs(everyMs: number): number {
  return Math.max(bondPeriodMs(everyMs), ANSWER_AFTER_CLOSE_MS);
}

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

/**
 * How much of Vouch's own downtime fell after the window closed, and so would have been charged to the technician.
 * Vouch was down from `lastBeat` to `restartAt`. Downtime before the window closed costs the technician nothing.
 * The window's close moves later by exactly this amount.
 */
export function downtimeCharge(lastBeat: number, restartAt: number, closesAt: number): number {
  return Math.max(0, restartAt - Math.max(lastBeat, closesAt));
}
