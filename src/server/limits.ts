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

/**
 * Called inside the transaction that creates the job, so two jobs created at the same instant can't both squeeze through.
 * Throws a message a person can act on.
 */
export function checkGuestLimits(visitor: string, ipH: string, t: number, fail: (status: number, msg: string) => never) {
  if (!limitsOn()) return;
  const vActive = settings.num('visitor_active_max'), vDaily = settings.num('visitor_daily_max');
  const iActive = settings.num('ip_active_max'), iDaily = settings.num('ip_daily_max');
  if (count(`SELECT COUNT(*) c FROM jobs WHERE visitor = ? AND state IN ${ACTIVE}`, visitor) >= vActive)
    fail(429, 'You already have a bond locked. Finish that job, or cancel the offer if the customer hasn\'t accepted it, before starting another.');
  if (count('SELECT COUNT(*) c FROM jobs WHERE visitor = ? AND created_at > ?', visitor, t - DAY) >= vDaily)
    fail(429, `You've reached today's limit of ${vDaily} jobs. Try again tomorrow.`);
  if (count(`SELECT COUNT(*) c FROM jobs WHERE ip_hash = ? AND state IN ${ACTIVE}`, ipH) >= iActive)
    fail(429, 'Too many bonds are locked from your network right now. Wait for one to finish, then try again.');
  if (count('SELECT COUNT(*) c FROM jobs WHERE ip_hash = ? AND created_at > ?', ipH, t - DAY) >= iDaily)
    fail(429, `Your network has reached today's limit of ${iDaily} jobs. Try again tomorrow.`);
}

// A plain request limit for the whole API, per address: a stuck script can't use the app up. A page polls once a second.
const hits = new Map<string, number[]>();
export function requestLimit(req: Request, res: Response, next: NextFunction) {
  if (!limitsOn()) return next();
  const t = Date.now();
  const k = ipKey(req.ip);
  const recent = (hits.get(k) ?? []).filter((x) => t - x < 60_000);
  recent.push(t);
  hits.set(k, recent);
  if (hits.size > 5000) for (const [key, v] of hits) if (!v.some((x) => t - x < 60_000)) hits.delete(key);
  if (recent.length > settings.num('ip_requests_per_minute')) {
    res.setHeader('Retry-After', '10');
    return res.status(429).json({ error: 'Too many requests from your network. Wait a few seconds and try again.' });
  }
  next();
}
