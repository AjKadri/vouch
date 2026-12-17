// Who is asking, and how much one visitor may do. Nothing here stores an address: only a keyed hash.
import { createHmac, randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.js';
import * as settings from './settings.js';

/**
 * The key a visitor's address is counted under. Behind Caddy, Express (`trust proxy` = loopback) reads the real client
 * address from the X-Forwarded-For that Caddy sets, so `req.ip` is the visitor and never Caddy's own 127.0.0.1.
 * An IPv4 address counts as itself. An IPv6 address counts as its /64, because one home connection owns a whole /64
 * and could otherwise rotate through billions of addresses.
 */
export function ipKey(ip: string | undefined): string {
  let a = (ip ?? '').trim().replace(/^::ffff:/i, '');
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return 'unknown';
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
}

function salt(): string {
  let s = settings.meta('ip_salt');
  if (!s) {
    s = randomBytes(24).toString('hex');
    settings.setMeta('ip_salt', s);
  }
  return s;
}
/** What is stored about an address: a keyed hash, not reversible without the key, and the key never leaves the database. */
export function ipHash(ip: string | undefined): string {
  return createHmac('sha256', salt()).update(ipKey(ip)).digest('hex').slice(0, 24);
}

const DAY = 24 * 3600_000;
const ACTIVE = "('locking','offered','accepted','late','paused','returning')";
const count = (sql: string, ...p: (string | number)[]) => (db.prepare(sql).get(...p) as { c: number }).c;

export const limitsOn = () => settings.num('guest_limits') !== 0;

/** "40 seconds", "12 minutes", "3 hours 20 minutes". Rounded up, so it never says to come back too soon. */
export function inWords(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  const n = (v: number, unit: string) => `${v} ${unit}${v === 1 ? '' : 's'}`;
  if (s < 60) return n(s, 'second');
  const m = Math.ceil(s / 60);
  if (m < 60) return n(m, 'minute');
  return m % 60 ? `${n(Math.floor(m / 60), 'hour')} ${n(m % 60, 'minute')}` : n(m / 60, 'hour');
}

/** A bond takes a few seconds to come back after its job ends. */
const RETURN_MS = 10_000;

export type Waiting = { state: string };
/** `retryAfter` (seconds) is given only when the time is certain, not when it depends on what someone else does. */
export type Fail = (status: number, msg: string, retryAfter?: number) => never;

/**
 * Called inside the transaction that creates the job, so two jobs created at the same instant can't both squeeze through.
 * Every refusal says when to try again. `freeBy` is the latest a job's bond should be back if nothing changes it.
 * The daily limits are checked first: while one applies, finishing a job would not help.
 */
export function checkGuestLimits<J extends Waiting>(visitor: string, ipH: string, t: number, freeBy: (job: J) => number, fail: Fail) {
  if (!limitsOn()) return;
  const daily = (column: 'visitor' | 'ip_hash', value: string, max: number, who: string) => {
    if (count(`SELECT COUNT(*) c FROM jobs WHERE ${column} = ? AND created_at > ?`, value, t - DAY) < max) return;
    // Room opens when the oldest of the last `max` jobs is 24 hours old.
    const row = db.prepare(`SELECT created_at FROM jobs WHERE ${column} = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?`)
      .get(value, t - DAY, Math.max(0, max - 1)) as { created_at: number } | undefined;
    const wait = row ? row.created_at + DAY - t : DAY;
    fail(429, `${who} the limit of ${max} jobs in 24 hours. You can create another in ${inWords(wait)}.`, Math.ceil(wait / 1000));
  };
  const active = (column: 'visitor' | 'ip_hash', value: string) =>
    db.prepare(`SELECT * FROM jobs WHERE ${column} = ? AND state IN ${ACTIVE}`).all(value) as unknown as J[];
  const soonest = (jobs: J[]) => inWords(Math.max(0, Math.min(...jobs.map(freeBy)) - t) + RETURN_MS);

  daily('visitor', visitor, settings.num('visitor_daily_max'), "You've reached");
  daily('ip_hash', ipH, settings.num('ip_daily_max'), 'Phones on one network can share an address, and your network has reached');

  const mine = active('visitor', visitor);
  if (mine.length >= settings.num('visitor_active_max')) {
    const job = mine[0];
    const locked = 'You already have a bond locked';
    if (!job) fail(429, 'New bonds are switched off for now. Try again later.');
    if (job.state === 'returning') fail(429, 'Your last bond is still coming back to you. Try again in a few seconds.');
    if (job.state === 'locking') fail(429, 'Your last bond is still being locked. Try again in a minute.');
    if (job.state === 'offered') fail(429, `${locked}, on a job the customer hasn't accepted. Take that offer back on your job page and you can try again in a few seconds. If you leave it, the bond comes back by itself in ${soonest(mine)}.`);
    fail(429, `${locked}, on a job in progress. You can try again as soon as it finishes: if nothing changes, that is within ${soonest(mine)}.`);
  }
  const network = active('ip_hash', ipH);
  const iActive = settings.num('ip_active_max');
  if (network.length >= iActive)
    fail(429, `Your network already has ${iActive} bonds locked, the most at one time.${network.length ? ` Try again when one finishes: if nothing changes, that is within ${soonest(network)}.` : ''}`);
}

// A plain request limit for the whole API, per address: a stuck script can't use the app up. A page polls once a second.
// Only requests that were let through are counted, so the time given in a refusal is the time it really opens.
const hits = new Map<string, number[]>();
export function requestLimit(req: Request, res: Response, next: NextFunction) {
  if (!limitsOn()) return next();
  const t = Date.now();
  const k = ipKey(req.ip);
  const recent = (hits.get(k) ?? []).filter((x) => t - x < 60_000);
  const max = settings.num('ip_requests_per_minute');
  if (hits.size > 5000) for (const [key, v] of hits) if (!v.some((x) => t - x < 60_000)) hits.delete(key);
  if (recent.length >= max) {
    hits.set(k, recent);
    const wait = Math.max(1, Math.ceil(((recent[recent.length - max] ?? t) + 60_000 - t) / 1000));
    res.setHeader('Retry-After', String(wait));
    return res.status(429).json({ error: `Too many requests from your network. Try again in ${inWords(wait * 1000)}.`, retryAfterSeconds: wait });
  }
  recent.push(t);
  hits.set(k, recent);
  next();
}
