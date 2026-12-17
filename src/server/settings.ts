import { db } from './db.js';

// Operator overrides live in the database so they can change without a restart. Defaults come from PLAN.md.
const DEFAULTS = {
  refill_below: 100,          // CKB: refill a channel when tech's spendable funds on it fall below this
  refill_amount: 100,         // CKB per refill, never more than cust can spare on that channel
  alert_below: 200,           // CKB: alert and stop new jobs when tech's total spendable funds stay below this
  offer_ttl_ms: 15 * 60_000,  // an unaccepted offer returns its bond after this long
  lock_delay_ms: 0,           // fault hook for the checks: wait this long after locking each slice
  lock_fail_after: 0,         // fault hook for the checks: if above 0, fail locking after this many slices
} as const;
export type NumKey = keyof typeof DEFAULTS;

export function num(key: NumKey): number {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  const v = r ? Number(r.value) : NaN;
  return Number.isFinite(v) ? v : DEFAULTS[key];
}
export function str(key: string): string | undefined {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}
export function unset(key: string) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export function meta(key: string): string | undefined {
  return (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}
export function setMeta(key: string, value: string) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
