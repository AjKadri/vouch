import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { BOND_CKB, INTERVAL_MS, SLICES, slicesDue, bondPeriodMs, downtimeCharge, type PayEvery } from './clock.js';
import { db, tx } from './db.js';
import * as fiber from './fiber.js';
import { fundsLow, maintain } from './funds.js';
import * as settings from './settings.js';
import { raiseAlert } from './alerts.js';
import { checkGuestLimits } from './limits.js';

export class UserError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Job = {
  id: string; tech_token: string; tech_name: string; customer_name: string;
  state: string; result: string | null; pay_every: PayEvery;
  window_kind: 'relative' | 'fixed'; window_minutes: number | null;
  closes_at: number | null; pay_count: number | null; channel: string;
  code_secret: string; cust_token_hash: string | null;
  created_at: number; offered_at: number | null; accepted_at: number | null;
  arrived_at: number | null; ended_at: number | null; downtime_ms: number; offer_ttl_ms: number | null;
};
type Slice = { job_id: string; n: number; hash: string; preimage: string; channel: string; state: string; lost: number };

const q = {
  job: (id: string) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Job | undefined,
  jobByToken: (t: string) => db.prepare('SELECT * FROM jobs WHERE tech_token = ?').get(t) as Job | undefined,
  slices: (id: string) => db.prepare('SELECT * FROM slices WHERE job_id = ? ORDER BY n').all(id) as Slice[],
};

const now = () => Date.now();
const rid = (bytes: number) => randomBytes(bytes).toString('base64url');
const clean = (s: unknown, max: number) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

function setSlice(jobId: string, n: number, state: string) {
  db.prepare('UPDATE slices SET state = ?, updated_at = ? WHERE job_id = ? AND n = ?').run(state, now(), jobId, n);
}
function ledger(jobId: string, party: 'tech' | 'customer', delta: number, reason: string) {
  db.prepare('INSERT INTO ledger (job_id, party, delta, reason, at) VALUES (?,?,?,?,?)').run(jobId, party, delta, reason, now());
}

// ───────────────────────── arrival code ─────────────────────────
const CODE_STEP_MS = 30_000;
function codeAt(secret: string, step: number): string {
  const mac = createHmac('sha256', secret).update(String(step)).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}
function currentCode(secret: string, t = now()) {
  const step = Math.floor(t / CODE_STEP_MS);
  return { value: codeAt(secret, step), expiresAt: (step + 1) * CODE_STEP_MS };
}
function codeValid(secret: string, input: string, t = now()): boolean {
  const step = Math.floor(t / CODE_STEP_MS);
  const want = [step - 1, step, step + 1].map((s) => codeAt(secret, s));
  return want.some((w) => w.length === input.length && timingSafeEqual(Buffer.from(w), Buffer.from(input)));
}
const failedCodes = new Map<string, number[]>();

// ───────────────────────── create ─────────────────────────
/** Jobs this process is locking right now. Each call ends by itself, because every node call has a timeout. */
const lockingNow = new Set<string>();

export type CreateInput = {
  techName?: string; customerName?: string; payEvery?: string;
  window?: { kind?: string; minutes?: number; at?: number };
};

/** Who is creating the job, as the server saw it: an anonymous visitor id and a keyed hash of the network address. Absent in tests. */
export type Origin = { visitor: string; ipHash: string };

export async function createJob(input: CreateInput, origin?: Origin): Promise<{ id: string; techToken: string }> {
  const payEvery = input.payEvery as PayEvery;
  if (payEvery !== 'minute' && payEvery !== '10s') throw new UserError(400, 'Choose whether it pays every minute or every 10 seconds.');
  const customerName = clean(input.customerName, 60);
  if (!customerName) throw new UserError(400, "Enter the customer's name.");
  const techName = clean(input.techName, 60);
  if (!techName) throw new UserError(400, 'Enter the technician\'s name.');
  const t0 = now();

  const w = input.window ?? {};
  let closesAt: number | null = null;
  let windowMinutes: number | null = null;
  if (w.kind === 'relative') {
    if (![1, 15, 30, 60].includes(Number(w.minutes))) throw new UserError(400, 'Choose a window of 1, 15, 30 or 60 minutes.');
    windowMinutes = Number(w.minutes);
  } else if (w.kind === 'fixed') {
    closesAt = Number(w.at);
    if (!Number.isFinite(closesAt) || closesAt <= t0 + 60_000) throw new UserError(400, 'Choose a time at least a minute from now.');
    if (closesAt + bondPeriodMs(INTERVAL_MS[payEvery]) > t0 + config.maxJobMs)
      throw new UserError(400, `That time is too far away. A job has to be able to finish within 12 hours of locking the bond, and it takes ${SLICES} intervals after the window closes to pay it out.`);
  } else throw new UserError(400, 'Choose an arrival window.');

  if (fundsLow()) throw new UserError(503, 'Vouch is full right now: its payment balance is being topped up and new jobs are paused. Try again in a few minutes.');
  // Reserve a channel and the slice rows in one synchronous step, so two jobs can't take the same room.
  let channels: fiber.ChannelInfo[];
  try {
    channels = await fiber.listChannels();
  } catch (e) {
    if (e instanceof fiber.NodeDown) throw new UserError(503, "Vouch's payment node is restarting. Try again in a minute.");
    throw e;
  }
  const id = rid(9), techToken = rid(24), codeSecret = rid(20);
  const slices: { n: number; hash: string; preimage: string }[] = [];
  for (let n = 1; n <= SLICES; n++) slices.push({ n, ...fiber.makeSecret() });
  const channel = tx(() => {
    if (origin) checkGuestLimits(origin.visitor, origin.ipHash, t0, (status, msg) => { throw new UserError(status, msg); });
    const used = new Map<string, number>();
    for (const r of db.prepare("SELECT channel, COUNT(*) c FROM slices WHERE state IN ('locking','held','paying','returning') GROUP BY channel").all() as any[])
      used.set(r.channel, r.c);
    const ok = channels
      .filter((c) => c.ready && c.techSpendable >= BOND_CKB + 2 && (used.get(c.outpoint) ?? 0) + SLICES <= config.maxHeldPerChannel)
      .sort((a, b) => (used.get(a.outpoint) ?? 0) - (used.get(b.outpoint) ?? 0));
    if (!ok.length) return null;
    const ch = ok[0].outpoint;
    db.prepare(`INSERT INTO jobs (id, tech_token, tech_name, customer_name, state, pay_every, window_kind, window_minutes, closes_at, channel, code_secret, created_at, visitor, ip_hash)
                VALUES (?,?,?,?, 'locking', ?,?,?,?,?,?,?,?,?)`).run(id, techToken, techName, customerName, payEvery, w.kind!, windowMinutes, closesAt, ch, codeSecret, t0, origin?.visitor ?? null, origin?.ipHash ?? null);
    const ins = db.prepare("INSERT INTO slices (job_id, n, hash, preimage, channel, state, updated_at) VALUES (?,?,?,?,?, 'locking', ?)");
    for (const s of slices) ins.run(id, s.n, s.hash, s.preimage, ch, t0);
    ledger(id, 'tech', BOND_CKB, 'test balance');
    ledger(id, 'tech', -BOND_CKB, 'bond locked');
    return ch;
  });
  if (!channel) throw new UserError(503, 'Vouch is full right now: every channel is holding as many bonds as it safely can. Try again in a few minutes.');

  lockingNow.add(id); // the sweep must not abandon a job this call is still locking
  try {
    let locked = 0;
    for (const s of slices) {
      await fiber.lockSlice(s.hash, channel);
      locked++;
      const delay = settings.num('lock_delay_ms');
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      const failAfter = settings.num('lock_fail_after');
      if (failAfter > 0 && locked >= failAfter) throw new Error(`fault hook: locking failed after ${locked} slices`);
    }
    const deadline = now() + 30_000;
    for (;;) {
      const st = await Promise.all(slices.map((s) => fiber.invoiceStatus(s.hash)));
      if (st.every((x) => x === 'Received')) break;
      if (now() > deadline) throw new Error('not all slices reached Received');
      await new Promise((r) => setTimeout(r, 50));
    }
  } catch (e) {
    console.error(`job ${id}: locking failed: ${(e as Error).message}`);
    abandonLocking(id); // only acts if the job is still `locking`: never undoes a job that has moved on
    throw new UserError(502, "Vouch couldn't lock the bond, so nothing is held. Please try again.");
  } finally {
    lockingNow.delete(id);
  }
  tx(() => {
    const r = db.prepare("UPDATE jobs SET state = 'offered', offered_at = ? WHERE id = ? AND state = 'locking'").run(now(), id);
    if (Number(r.changes) !== 1) throw new UserError(502, "Vouch couldn't lock the bond in time, so nothing is held. Please try again.");
    db.prepare("UPDATE slices SET state = 'held', updated_at = ? WHERE job_id = ?").run(now(), id);
  });
  console.log(`job ${id}: ${SLICES} slices locked (${payEvery}, ${w.kind})`);
  return { id, techToken };
}

// ───────────────────────── offers ─────────────────────────
/** An unaccepted offer returns its bond at this time: after the limit, or when a fixed arrival time comes, if sooner. */
function offerExpiresAt(job: Job): number {
  const t = (job.offered_at ?? job.created_at) + (job.offer_ttl_ms ?? settings.num('offer_ttl_ms'));
  return job.window_kind === 'fixed' && job.closes_at ? Math.min(t, job.closes_at) : t;
}

// ───────────────────────── customer ─────────────────────────
function custMatches(job: Job, secret: string | undefined): boolean {
  if (!job.cust_token_hash || !secret) return false;
  const a = Buffer.from(createHash('sha256').update(secret).digest('hex'));
  const b = Buffer.from(job.cust_token_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function accept(id: string): string {
  const secret = rid(24);
  tx(() => {
    const job = q.job(id);
    if (!job) throw new UserError(404, 'No such job.');
    if (job.state !== 'offered') throw new UserError(409, job.state === 'accepted' || job.state === 'late' ? 'Already accepted.' : 'This offer is no longer open.');
    const t = now();
    if (job.window_kind === 'fixed' && t >= job.closes_at!) throw new UserError(410, 'The arrival time has already passed.');
    if (t >= offerExpiresAt(job)) throw new UserError(410, 'This offer has expired.');
    const closesAt = job.window_kind === 'relative' ? t + job.window_minutes! * 60_000 : job.closes_at!;
    db.prepare("UPDATE jobs SET state = 'accepted', accepted_at = ?, closes_at = ?, cust_token_hash = ? WHERE id = ?")
      .run(t, closesAt, createHash('sha256').update(secret).digest('hex'), id);
  });
  return secret;
}

/**
 * The customer declines an offer. Pays nothing.
 * Once a job is accepted nobody can cancel it here: not the technician with the customer's link, and not the
 * customer either until Slice 5 builds cancelling. The server refuses, whatever the page shows.
 */
export function decline(id: string, custSecret: string | undefined): void {
  const job = q.job(id);
  if (!job) throw new UserError(404, 'No such job.');
  if (job.state === 'offered') {
    finalize(id, 'declined', 0);
  } else if (job.state === 'accepted' || job.state === 'late') {
    if (custMatches(job, custSecret)) throw new UserError(409, 'Cancelling an accepted job is not available yet.');
    throw new UserError(403, "This job was already accepted on another device. If that wasn't you, don't rely on it. Ask for a new link.");
  } else throw new UserError(409, 'This job has already finished.');
}

/**
 * The technician takes back an offer nobody has accepted: the bond returns, nothing is paid. Once a customer has accepted,
 * this is refused: an accepted job can only be ended by the customer's own browser (Slice 5) or by arrival.
 * It shares one transaction rule with accept(), so if both happen at once exactly one of them wins.
 */
export function withdraw(techToken: string): void {
  const job = q.jobByToken(techToken);
  if (!job) throw new UserError(404, 'No such job.');
  if (job.state !== 'offered') throw new UserError(409, job.state === 'locking' ? 'The bond is still being locked.' : job.state === 'accepted' || job.state === 'late' ? 'The customer has already accepted this job, so it can no longer be taken back.' : 'This job has already finished.');
  if (!finalize(job.id, 'declined', 0)) throw new UserError(409, 'The customer accepted at the same moment, so this job can no longer be taken back.');
}

/**
 * The customer's private link, or the copy their browser saved, hands the secret back to claim the job on a new phone or
 * a browser that lost its cookie. Only the real secret works; the server never says what the right one is.
 */
export function claim(id: string, secret: string | undefined): string {
  const job = q.job(id);
  if (!job || !custMatches(job, secret)) throw new UserError(403, "That private link isn't right for this job. Ask the technician for a new link.");
  return secret!;
}

// ───────────────────────── arrival ─────────────────────────
/** Ends a job. Slices already paid or being paid stay paid: the count never goes below them. One caller wins; the rest get false. */
function finalize(id: string, result: string, payCount: number, arrivedAt: number | null = null): boolean {
  return tx(() => {
    const committed = (db.prepare("SELECT COUNT(*) c FROM slices WHERE job_id = ? AND state IN ('paying','paid')").get(id) as { c: number }).c;
    payCount = Math.min(SLICES, Math.max(payCount, committed));
    const r = db.prepare(
      "UPDATE jobs SET state = 'returning', result = ?, pay_count = ?, arrived_at = ?, ended_at = ? WHERE id = ? AND state IN ('offered','accepted','late')",
    ).run(result, payCount, arrivedAt, now(), id);
    return Number(r.changes) === 1;
  });
}

export function arrive(techToken: string, code: string): { result: string } {
  const job = q.jobByToken(techToken);
  if (!job) throw new UserError(404, 'No such job.');
  if (job.state !== 'accepted' && job.state !== 'late') throw new UserError(409, job.state === 'offered' ? "The customer hasn't accepted yet, so there is no code." : 'This job has already finished.');
  const t = now();
  const recent = (failedCodes.get(job.id) ?? []).filter((x) => t - x < 60_000);
  if (recent.length >= 8) throw new UserError(429, 'Too many wrong codes. Wait a minute and try again.');
  if (!codeValid(job.code_secret, clean(code, 12), t)) {
    failedCodes.set(job.id, [...recent, t]);
    for (const [k, v] of failedCodes) if (!v.some((x) => t - x < 60_000)) failedCodes.delete(k);
    throw new UserError(400, "That code doesn't match. Ask the customer to read the one on their screen.");
  }
  const due = slicesDue(t - job.closes_at!, INTERVAL_MS[job.pay_every]);
  const result = t <= job.closes_at! ? 'on_time' : due >= SLICES ? 'no_show' : 'late';
  if (!finalize(job.id, result, result === 'on_time' ? 0 : due, t)) throw new UserError(409, 'This job has already finished.');
  console.log(`job ${job.id}: arrival confirmed, result ${result}, ${result === 'on_time' ? 0 : due} slices to pay`);
  return { result };
}

// ───────────────────────── views ─────────────────────────
function sliceView(id: string) {
  return q.slices(id).map((s) => ({ n: s.n, state: s.state === 'locking' ? 'held' : s.state, hash: s.hash, lost: s.lost === 1 }));
}
function summary(job: Job, slices: ReturnType<typeof sliceView>) {
  const t = now();
  const every = INTERVAL_MS[job.pay_every];
  const lateMs = job.closes_at ? Math.max(0, (job.arrived_at ?? t) - job.closes_at) : 0;
  return {
    id: job.id, state: job.state, result: job.result, techName: job.tech_name, customerName: job.customer_name,
    payEvery: job.pay_every, payEveryLabel: job.pay_every === 'minute' ? 'every minute' : 'every 10 seconds',
    windowKind: job.window_kind, windowMinutes: job.window_minutes,
    closesAt: job.closes_at, acceptedAt: job.accepted_at, arrivedAt: job.arrived_at, serverNow: t,
    bond: BOND_CKB, due: slicesDue(lateMs, every), downtimeMs: job.downtime_ms, payCount: job.pay_count,
    offerExpiresAt: job.state === 'offered' ? offerExpiresAt(job) : null,
    paid: slices.filter((s) => s.state === 'paid').length,
    returned: slices.filter((s) => s.state === 'returned').length,
    // Slices that were owed to the customer but whose lock was gone. Returned to the technician, never shown as paid.
    lost: slices.filter((s) => s.lost).length,
    slices,
  };
}

export function techView(token: string) {
  const job = q.jobByToken(token);
  if (!job) throw new UserError(404, 'No such job.');
  return { ...summary(job, sliceView(job.id)), customerPath: `/c/${job.id}`, record: paymentRecord(job.id) };
}

export function customerView(id: string, custSecret: string | undefined) {
  const job = q.job(id);
  if (!job || job.state === 'locking') throw new UserError(404, 'No such job.');
  const mine = custMatches(job, custSecret);
  const slices = sliceView(job.id);
  if (job.state === 'offered') return { ...summary(job, slices), viewer: 'visitor' as const };
  if (!mine) {
    // Someone without the accepting browser's cookie: no code, no live detail.
    const active = job.state === 'accepted' || job.state === 'late';
    return { id: job.id, state: active ? 'accepted_elsewhere' : job.state, result: job.result, techName: job.tech_name, viewer: 'other' as const, serverNow: now() };
  }
  const active = job.state === 'accepted' || job.state === 'late';
  // `privatePath` goes only to a browser that proved it is the customer's: never to the technician, never to another browser.
  return { ...summary(job, slices), viewer: 'customer' as const, code: active ? currentCode(job.code_secret) : null, privatePath: `/c/${job.id}#${custSecret}` };
}

export function paymentRecord(id: string) {
  const rows = db.prepare('SELECT party, SUM(delta) AS total FROM ledger WHERE job_id = ? GROUP BY party').all(id) as any[];
  return Object.fromEntries(rows.map((r) => [r.party, r.total]));
}

// ───────────────────────── the clock and the money ─────────────────────────
// Rules for every slice, whatever the app thinks it intended:
//  - The cust node's invoice is the truth. `Paid` means paid, so a slice is marked paid only then, and always then.
//  - A slice is marked returned only when the invoice is cancelled and tech's payment has failed. If a node can't be
//    reached, nothing is decided; the next tick asks again.
//  - Every state change is a guarded update inside one transaction, so two callers can never pay or return a slice twice.
const lastTry = new Map<string, number>();
/** Re-sends are allowed every 5 s while the invoice stays unchanged, because a node may have been down when we asked. */
function due(kind: string, hash: string, everyMs = 5000): boolean {
  const k = `${kind}:${hash}`;
  const t = now();
  if (t - (lastTry.get(k) ?? 0) < everyMs) return false;
  lastTry.set(k, t);
  return true;
}

function markPaid(jobId: string, n: number) {
  tx(() => {
    const cur = db.prepare('SELECT state FROM slices WHERE job_id = ? AND n = ?').get(jobId, n) as { state: string };
    if (cur.state === 'paid') return;
    setSlice(jobId, n, 'paid');
    ledger(jobId, 'customer', 1, `slice ${n} paid`);
  });
}
function markReturned(jobId: string, n: number) {
  tx(() => {
    const cur = db.prepare('SELECT state FROM slices WHERE job_id = ? AND n = ?').get(jobId, n) as { state: string };
    if (cur.state === 'returned' || cur.state === 'paid') return;
    setSlice(jobId, n, 'returned');
    ledger(jobId, 'tech', 1, `slice ${n} returned`);
  });
}

/**
 * Is slice n owed right now? Asked again from the database, in the same synchronous step that starts the payment,
 * because the job may have ended since this tick began: an arrival a moment before a slice fell due must win.
 */
function owed(jobId: string, n: number): boolean {
  const job = q.job(jobId);
  if (!job) return false;
  if (job.state === 'accepted' || job.state === 'late') return n <= slicesDue(now() - job.closes_at!, INTERVAL_MS[job.pay_every]);
  if (job.state === 'returning' || job.state === 'done') return n <= (job.pay_count ?? 0);
  return false;
}

async function paySlice(job: Job, s: Slice) {
  const st = await fiber.invoiceStatus(s.hash);
  if (st === 'Paid') return markPaid(job.id, s.n);
  if (!owed(job.id, s.n)) return;
  if (st !== 'Received') {
    // Owed, but the lock is gone (cancelled, expired or never there). If tech's payment is also definitely over, nobody can
    // be paid this slice. It is recorded as returned, flagged lost, and an alert goes out. It is never shown as paid.
    const pay = await fiber.paymentStatus(s.hash);
    if (pay === 'Failed' || pay === 'NotFound') return markLost(job.id, s.n);
    return; // tech's payment still moving: decide on a later tick
  }
  if (s.state === 'held' || s.state === 'locking') setSlice(job.id, s.n, 'paying');
  if (due('settle', s.hash)) {
    try {
      await fiber.settle(s.hash, s.preimage);
    } catch (e) {
      console.error(`job ${job.id} slice ${s.n}: settle failed: ${(e as Error).message}`);
    }
  }
}

/**
 * Slice n was owed to the customer, but its lock no longer exists and the payment behind it is over. The money is back
 * with tech, so the ledger credits the technician, exactly as for any returned slice. The customer is not paid and is told.
 */
function markLost(jobId: string, n: number) {
  const done = tx(() => {
    const cur = db.prepare('SELECT state FROM slices WHERE job_id = ? AND n = ?').get(jobId, n) as { state: string };
    if (cur.state === 'returned' || cur.state === 'paid') return false;
    // The job may have ended while we asked the nodes (an arrival wins): then the slice is no longer owed, and the
    // ordinary return path deals with it. Asked again here, in the same step that records it.
    if (!owed(jobId, n)) return false;
    db.prepare("UPDATE slices SET state = 'returned', lost = 1, updated_at = ? WHERE job_id = ? AND n = ?").run(now(), jobId, n);
    ledger(jobId, 'tech', 1, `slice ${n} returned: its lock was gone, so it could not be paid`);
    // No link, code or secret: only a short reference an operator can look up.
    raiseAlert(`Vouch: slice ${n} of job ${jobId.slice(0, 4)} was owed to a customer but its lock was gone, so it could not be paid. It was returned to the technician. Check the nodes.`);
    return true;
  });
  if (done) console.error(`job ${jobId} slice ${n}: owed but its lock is gone; recorded as returned, not paid, and alerted`);
}

async function returnSlice(job: Job, s: Slice) {
  const inv = await fiber.invoiceStatus(s.hash);
  if (inv === 'Paid') return markPaid(job.id, s.n); // it was settled after all: the node wins
  if (s.state === 'held' || s.state === 'locking') setSlice(job.id, s.n, 'returning');
  if (inv === 'Received' || inv === 'Open') {
    if (due('cancel', s.hash)) {
      try {
        await fiber.cancel(s.hash);
      } catch (e) {
        console.error(`job ${job.id} slice ${s.n}: cancel failed: ${(e as Error).message}`);
      }
    }
    return;
  }
  // Cancelled, expired or never created. Returned only once tech's payment is definitely over.
  const pay = await fiber.paymentStatus(s.hash);
  if (pay === 'Failed' || pay === 'NotFound') markReturned(job.id, s.n);
}

async function processJob(job: Job) {
  const t = now();
  const every = INTERVAL_MS[job.pay_every];
  if (job.state === 'accepted' || job.state === 'late') {
    const dueNow = slicesDue(t - job.closes_at!, every);
    if (t >= job.created_at + config.maxJobMs) {
      // 12 hours after locking: pay what was due, return everything else.
      if (finalize(job.id, 'expired', dueNow)) console.log(`job ${job.id}: 12-hour limit reached, returning what is unpaid`);
      job = q.job(job.id)!;
    } else {
      if (job.state === 'accepted' && t > job.closes_at!) db.prepare("UPDATE jobs SET state = 'late' WHERE id = ? AND state = 'accepted'").run(job.id);
      if (dueNow >= SLICES) {
        finalize(job.id, 'no_show', SLICES);
        job = q.job(job.id)!;
      } else {
        for (const s of q.slices(job.id)) if (s.n <= dueNow && (s.state === 'held' || s.state === 'paying')) await paySlice(job, s);
        return;
      }
    }
  }
  if (job.state === 'returning') {
    for (const s of q.slices(job.id)) {
      if (s.state === 'paid' || s.state === 'returned') continue;
      if (s.n <= job.pay_count!) await paySlice(job, s);
      else await returnSlice(job, s);
    }
    const left = q.slices(job.id).filter((s) => s.state !== 'paid' && s.state !== 'returned');
    if (!left.length) {
      const paid = q.slices(job.id).filter((s) => s.state === 'paid').length;
      db.prepare("UPDATE jobs SET state = 'done' WHERE id = ? AND state = 'returning'").run(job.id);
      console.log(`job ${job.id}: done (${job.result}), ${paid} paid, ${SLICES - paid} returned`);
    }
  }
}

/** Offers nobody accepted, jobs stuck locking, and jobs marked done with money still held all end up here. */
function sweep() {
  const t = now();
  for (const job of db.prepare("SELECT * FROM jobs WHERE state = 'offered'").all() as Job[]) {
    if (t >= offerExpiresAt(job) && finalize(job.id, 'expired', 0)) console.log(`job ${job.id}: nobody accepted it in time, returning the bond`);
  }
  // Locking takes a few seconds. A job still locking after 2 minutes will never finish.
  // Skip any job this process is still locking: abandoning it mid-way would return the bond twice and strand the later slices.
  for (const j of db.prepare("SELECT id FROM jobs WHERE state = 'locking' AND created_at < ?").all(t - 120_000) as { id: string }[]) if (!lockingNow.has(j.id)) abandonLocking(j.id);
  // A finished job must hold nothing. If it does, it isn't finished.
  const orphans = db.prepare(`SELECT DISTINCT j.id FROM jobs j JOIN slices s ON s.job_id = j.id
    WHERE j.state = 'done' AND s.state NOT IN ('paid','returned')`).all() as { id: string }[];
  for (const j of orphans) {
    db.prepare("UPDATE jobs SET state = 'returning' WHERE id = ? AND state = 'done'").run(j.id);
    console.error(`job ${j.id}: marked done with slices still held; returning them`);
  }
}
function abandonLocking(id: string) {
  tx(() => {
    const r = db.prepare("UPDATE jobs SET state = 'returning', result = 'expired', pay_count = 0, ended_at = ? WHERE id = ? AND state = 'locking'").run(now(), id);
    if (Number(r.changes) === 1) db.prepare("UPDATE slices SET state = 'returning', updated_at = ? WHERE job_id = ? AND state IN ('locking','held')").run(now(), id);
  });
}

let ticking = false;
export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    try {
      sweep();
    } catch (e) {
      console.error(`sweep: ${(e as Error).message}`); // a failing sweep must not stop payments
    }
    const jobs = db.prepare("SELECT * FROM jobs WHERE state IN ('accepted','late','returning')").all() as Job[];
    for (const job of jobs) {
      try {
        await processJob(job);
      } catch (e) {
        console.error(`job ${job.id}: tick error: ${(e as Error).message}`);
      }
    }
  } finally {
    ticking = false;
  }
}

/**
 * The heartbeat says when Vouch was last alive. It has its own timer, because a tick that is waiting on a slow node
 * must not look like downtime: that would credit the technician for time Vouch was running.
 */
export function heartbeat() {
  try {
    settings.setMeta('heartbeat', String(now()));
  } catch (e) {
    console.error(`heartbeat: ${(e as Error).message}`);
  }
}

/** Starts the app's timers. A failure in one pass is logged and the timers carry on; it never ends the process. */
export function startLoops(): () => void {
  const timers = [
    setInterval(() => void tick().catch((e) => console.error(`tick: ${(e as Error).message}`)), config.tickMs),
    setInterval(heartbeat, 1000),
    setInterval(() => void maintain().catch((e) => console.error(`funds: ${(e as Error).message}`)), 5000),
  ];
  return () => timers.forEach(clearInterval);
}

/** What the held-slice counts look like right now, for /api/status and the audit. */
export function heldSummary() {
  const rows = db.prepare("SELECT channel, COUNT(*) c FROM slices WHERE state IN ('locking','held','paying','returning') GROUP BY channel").all() as { channel: string; c: number }[];
  return { total: rows.reduce((a, r) => a + r.c, 0), perChannel: Object.fromEntries(rows.map((r) => [r.channel, r.c])) };
}

/**
 * On start-up.
 * 1. Anything still `locking` never finished locking: send it all back.
 * 2. Time Vouch itself was down is not the technician's fault. The last heartbeat says when we stopped; for every job
 *    that was late during that gap, the clock moves forward by the late part of the gap, so none of it is charged.
 */
export function recoverOnStart() {
  const t = now();
  for (const j of db.prepare("SELECT id FROM jobs WHERE state = 'locking'").all() as { id: string }[]) {
    abandonLocking(j.id);
    console.log(`job ${j.id}: was still locking at start-up, returning it`);
  }
  // One transaction: crediting the downtime and saving the new heartbeat succeed or fail together. If we died between
  // them, the next start would read the old heartbeat and credit the same downtime a second time.
  tx(() => {
    const beat = Number(settings.meta('heartbeat'));
    if (beat && t - beat > 3000) {
      for (const job of db.prepare("SELECT * FROM jobs WHERE state IN ('accepted','late') AND closes_at IS NOT NULL").all() as Job[]) {
        const overlap = downtimeCharge(beat, t, job.closes_at!);
        if (overlap <= 0) continue;
        const closesAt = job.closes_at! + overlap;
        db.prepare("UPDATE jobs SET closes_at = ?, downtime_ms = downtime_ms + ?, state = CASE WHEN ? > ? THEN 'accepted' ELSE state END WHERE id = ?")
          .run(closesAt, overlap, closesAt, t, job.id);
        console.log(`job ${job.id}: Vouch was down for ${Math.round((t - beat) / 1000)} s; ${Math.round(overlap / 1000)} s of it was after the window closed and is not charged`);
      }
    }
    settings.setMeta('heartbeat', String(t));
  });
}
