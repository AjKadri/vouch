import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { BOND_CKB, INTERVAL_MS, SLICES, slicesDue, bondPeriodMs, afterCloseMs, downtimeCharge, type PayEvery } from './clock.js';
import { db, tx } from './db.js';
import * as fiber from './fiber.js';
import { fundsLow, maintain } from './funds.js';
import * as settings from './settings.js';
import { raiseAlert } from './alerts.js';
import { checkGuestLimits, inWords } from './limits.js';

export class UserError extends Error {
  /** `retryAfter` is in seconds, for a refusal that says when to try again. */
  constructor(public status: number, message: string, public retryAfter?: number) {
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
  paused_at: number | null; paused_due: number | null; paused_late_ms: number | null; answer_by: number | null; pause_used: number; not_here_at: number | null;
  late_status: string | null; late_delta_ms: number | null; late_asked_at: number | null; orig_closes_at: number | null;
  code_fails: number; code_slow_at: number | null; ended_by: string | null;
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
  // This 30-second step and the one before, for a code read out just as it changed. Never one that hasn't been shown yet.
  const want = [step - 1, step].map((s) => codeAt(secret, s));
  return want.some((w) => w.length === input.length && timingSafeEqual(Buffer.from(w), Buffer.from(input)));
}
/** Slice 2's rule: 8 wrong codes in a minute lock that job for the rest of the minute. Held in memory, per job. */
const failedCodes = new Map<string, number[]>();
/** Slice 5: after this many wrong codes on one job, ever, that job allows one attempt a minute. The count is in the database. */
export const CODE_SLOW_AFTER = 20;
export const CODE_SLOW_MS = 60_000;
const LIVE = ['accepted', 'late', 'paused'];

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
  if (!techName) throw new UserError(400, 'Enter the tradesperson\'s name.');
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
    if (closesAt + afterCloseMs(INTERVAL_MS[payEvery]) > t0 + config.maxJobMs)
      throw new UserError(400, `That time is too far away. A job has to be able to finish within 12 hours of locking the bond, and up to ${inWords(afterCloseMs(INTERVAL_MS[payEvery]))} after the window closes are needed to pay it out and to answer an "I'm here".`);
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
    if (origin) checkGuestLimits<Job>(origin.visitor, origin.ipHash, t0, freeBy, (status, msg, retryAfter) => { throw new UserError(status, msg, retryAfter); });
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
  if (!channel) throw new UserError(503, `Vouch is full right now: every channel is holding as many bonds as it safely can. ${fullUntil()}`);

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

/** The latest a job's bond should be back if nothing changes it (a moved time or an "I'm here" tap can push it later). */
function freeBy(job: Job): number {
  if (job.state === 'locking') return job.created_at + 120_000;
  if (job.state === 'offered') return offerExpiresAt(job);
  const limit = job.created_at + config.maxJobMs;
  if (job.state === 'paused') return Math.min(job.answer_by!, limit);
  if (job.state === 'accepted' || job.state === 'late') return Math.min(job.closes_at! + bondPeriodMs(INTERVAL_MS[job.pay_every]), limit);
  return now();
}
/** When every channel is full: roughly when the first bond should come free. */
function fullUntil(): string {
  const jobs = db.prepare("SELECT * FROM jobs WHERE state IN ('locking','offered','accepted','late','paused','returning')").all() as Job[];
  if (!jobs.length) return 'Try again in a few minutes.';
  return `A place should open within ${inWords(Math.max(0, Math.min(...jobs.map(freeBy)) - now()) + 10_000)} if nothing changes.`;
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
    if (job.state !== 'offered') throw new UserError(409, LIVE.includes(job.state) ? 'Already accepted.' : 'This offer is no longer open.');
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
 * The customer declines an offer. Pays nothing. This is only for an offer nobody has accepted.
 * Once a job is accepted nobody can end it through here: a browser that didn't accept is refused (403), and the browser
 * that did accept is told to use cancel() instead. The server refuses whatever the page shows.
 */
export function decline(id: string, custSecret: string | undefined): void {
  const job = q.job(id);
  if (!job) throw new UserError(404, 'No such job.');
  if (job.state === 'offered') {
    closeOffer(id, 'customer');
  } else if (LIVE.includes(job.state)) {
    if (custMatches(job, custSecret)) throw new UserError(409, 'This job is accepted. To end it, use "Cancel this job".');
    throw new UserError(403, NOT_YOURS);
  } else throw new UserError(409, 'This job has already finished.');
}
const NOT_YOURS = "This job was already accepted on another device. If that wasn't you, don't rely on it. Ask for a new link.";

/**
 * The technician takes back an offer nobody has accepted: the bond returns, nothing is paid. Once a customer has accepted,
 * this is refused: an accepted job can only be ended by the customer's own browser (cancel) or by arrival.
 * It shares one transaction rule with accept(), so if both happen at once exactly one of them wins.
 */
export function withdraw(techToken: string): void {
  const job = q.jobByToken(techToken);
  if (!job) throw new UserError(404, 'No such job.');
  if (job.state !== 'offered') throw new UserError(409, job.state === 'locking' ? 'The bond is still being locked.' : LIVE.includes(job.state) ? 'The customer has already accepted this job, so it can no longer be taken back.' : 'This job has already finished.');
  if (!closeOffer(job.id, 'tech')) throw new UserError(409, 'The customer accepted at the same moment, so this job can no longer be taken back.');
}

/** Ends an offer nobody has accepted, and records who ended it. */
function closeOffer(id: string, by: 'tech' | 'customer'): boolean {
  return tx(() => {
    if (!finalizeIn(id, 'declined', 0, null, ['offered'])) return false;
    db.prepare('UPDATE jobs SET ended_by = ? WHERE id = ?').run(by, id);
    return true;
  });
}

/**
 * The customer's private link, or the copy their browser saved, hands the secret back to claim the job on a new phone or
 * a browser that lost its cookie. Only the real secret works, and only while the job is active; the server never says what
 * the right one is.
 */
export function claim(id: string, secret: string | undefined): string {
  const job = q.job(id);
  if (!job || !custMatches(job, secret)) throw new UserError(403, "That private link isn't right for this job. Ask the tradesperson for a new link.");
  if (!LIVE.includes(job.state)) throw new UserError(410, 'This job has ended, so its private link no longer works.');
  return secret!;
}

// ───────────────────────── arrival ─────────────────────────
const OPEN = ['offered', 'accepted', 'late', 'paused'];
/**
 * Ends a job. Slices already paid or being paid stay paid: the count never goes below them. One caller wins; the rest get false.
 * `from` is the states this caller means to end: a tick that read a job a moment ago must not end it if it has moved on since.
 * Runs inside the caller's transaction, so a caller that also reads or checks something does both in one step.
 */
function finalizeIn(id: string, result: string, payCount: number, arrivedAt: number | null = null, from: string[] = OPEN): boolean {
  const committed = (db.prepare("SELECT COUNT(*) c FROM slices WHERE job_id = ? AND state IN ('paying','paid')").get(id) as { c: number }).c;
  payCount = Math.min(SLICES, Math.max(payCount, committed));
  const r = db.prepare(
    `UPDATE jobs SET state = 'returning', result = ?, pay_count = ?, arrived_at = ?, ended_at = ?,
       late_status = CASE WHEN late_status = 'pending' THEN 'void' ELSE late_status END
     WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`,
  ).run(result, payCount, arrivedAt, now(), id, ...from);
  return Number(r.changes) === 1;
}
function finalize(id: string, result: string, payCount: number, arrivedAt: number | null = null, from: string[] = OPEN): boolean {
  return tx(() => finalizeIn(id, result, payCount, arrivedAt, from));
}

/** The outcome of an arrival at `arrivedAt` with `due` slices due at that moment (lateMs: how late, if at all). */
function arrivalResult(lateMs: number, due: number): 'on_time' | 'late' | 'no_show' {
  return lateMs <= 0 ? 'on_time' : due >= SLICES ? 'no_show' : 'late';
}

/**
 * The technician enters the customer's code. A job that is paused counts the arrival from the tap, exactly as the
 * customer saying "yes" would: showing the code at the door is the customer confirming.
 */
export function arrive(techToken: string, code: string): { result: string } {
  const first = q.jobByToken(techToken);
  if (!first) throw new UserError(404, 'No such job.');
  const t = now();
  const recent = (failedCodes.get(first.id) ?? []).filter((x) => t - x < 60_000);
  if (recent.length >= 8) {
    const wait = Math.max(1, Math.ceil((recent[recent.length - 8] + 60_000 - t) / 1000));
    throw new UserError(429, `Too many wrong codes. Try again in ${inWords(wait * 1000)}.`, wait);
  }
  const typed = clean(code, 12);
  const out = tx(() => {
    const job = q.job(first.id)!;
    if (!LIVE.includes(job.state)) throw new UserError(409, job.state === 'offered' ? "The customer hasn't accepted yet, so there is no code." : 'This job has already finished.');
    const slowed = job.code_fails >= CODE_SLOW_AFTER;
    if (slowed && job.code_slow_at != null && t - job.code_slow_at < CODE_SLOW_MS) {
      const wait = Math.ceil((CODE_SLOW_MS - (t - job.code_slow_at)) / 1000);
      throw new UserError(429, `Too many wrong codes on this job, so it now allows one attempt a minute. Try again in ${wait} second${wait === 1 ? '' : 's'}.`, wait);
    }
    // This attempt counts, right or wrong, once guessing is slowed.
    if (slowed) db.prepare('UPDATE jobs SET code_slow_at = ? WHERE id = ?').run(t, job.id);
    if (!codeValid(job.code_secret, typed, t)) {
      db.prepare('UPDATE jobs SET code_fails = code_fails + 1 WHERE id = ?').run(job.id);
      return null;
    }
    const every = INTERVAL_MS[job.pay_every];
    const paused = job.state === 'paused';
    const arrivedAt = paused ? job.paused_at! : t;
    const due = paused ? job.paused_due! : slicesDue(t - job.closes_at!, every);
    const result = arrivalResult(paused ? job.paused_late_ms! : t - job.closes_at!, due);
    if (!finalizeIn(job.id, result, result === 'on_time' ? 0 : due, arrivedAt, LIVE)) throw new UserError(409, 'This job has already finished.');
    return { result, due: result === 'on_time' ? 0 : due, id: job.id };
  });
  if (!out) {
    failedCodes.set(first.id, [...recent, t]);
    for (const [k, v] of failedCodes) if (!v.some((x) => t - x < 60_000)) failedCodes.delete(k);
    throw new UserError(400, "That code doesn't match. Ask the customer to read the one on their screen.");
  }
  console.log(`job ${out.id}: arrival confirmed, result ${out.result}, ${out.due} slices to pay`);
  return { result: out.result };
}

// ───────────────────────── "I'm here" ─────────────────────────
function needCustomer(job: Job | undefined, secret: string | undefined): Job {
  if (!job || job.state === 'locking') throw new UserError(404, 'No such job.');
  if (job.state === 'offered') throw new UserError(409, 'Nobody has accepted this job yet.');
  if (!custMatches(job, secret)) throw new UserError(403, NOT_YOURS);
  return job;
}

/**
 * The technician taps "I'm here" because the customer won't confirm. Once per job. Payments stop at what was due at this
 * moment. The customer has until `answer_ms` after the tap, and never less than `answer_after_close_ms` (or the bond period,
 * if longer) after the window closes, to say yes or "not here". No deadline runs past the job's 12-hour limit.
 */
export function here(techToken: string): { answerBy: number } {
  return tx(() => {
    const job = q.jobByToken(techToken);
    if (!job) throw new UserError(404, 'No such job.');
    if (job.state === 'offered' || job.state === 'locking') throw new UserError(409, "The customer hasn't accepted yet.");
    if (job.state === 'paused') throw new UserError(409, "You've already told the customer you're here. Waiting for their answer.");
    if (!LIVE.includes(job.state)) throw new UserError(409, 'This job has already finished.');
    if (job.pause_used) throw new UserError(409, 'You can tap "I\'m here" only once per job. Enter the customer\'s code to confirm your arrival.');
    const t = now(), every = INTERVAL_MS[job.pay_every];
    const due = slicesDue(t - job.closes_at!, every);
    if (due >= SLICES) throw new UserError(409, 'Every slice is already due, so this job is ending as a no-show.');
    const answerBy = Math.min(
      Math.max(job.closes_at! + Math.max(bondPeriodMs(every), settings.num('answer_after_close_ms')), t + settings.num('answer_ms')),
      job.created_at + config.maxJobMs,
    );
    const r = db.prepare(
      `UPDATE jobs SET state = 'paused', paused_at = ?, paused_due = ?, paused_late_ms = ?, answer_by = ?, pause_used = 1,
         late_status = CASE WHEN late_status = 'pending' THEN 'lapsed' ELSE late_status END
       WHERE id = ? AND state IN ('accepted','late')`,
    ).run(t, due, Math.max(0, t - job.closes_at!), answerBy, job.id);
    if (Number(r.changes) !== 1) throw new UserError(409, 'This job has already finished.');
    console.log(`job ${job.id}: technician tapped "I'm here" with ${due} slices due; the customer has until ${new Date(answerBy).toISOString()}`);
    return { answerBy };
  });
}

/** The customer answers "I'm here": yes (arrival counts from the tap) or not here (the clock runs again, missed intervals are paid). */
export function answerHere(id: string, secret: string | undefined, answer: unknown): { result: string | null } {
  if (answer !== 'yes' && answer !== 'not_here') throw new UserError(400, 'Answer yes or not here.');
  return tx(() => {
    const job = needCustomer(q.job(id), secret);
    if (job.state !== 'paused') throw new UserError(409, job.result ? 'This job has already finished.' : "There's nothing to answer right now.");
    const t = now();
    if (t >= job.answer_by!) throw new UserError(410, "The time to answer has passed. The job is ending as unconfirmed.");
    if (answer === 'yes') {
      const result = arrivalResult(job.paused_late_ms!, job.paused_due!);
      if (!finalizeIn(id, result, result === 'on_time' ? 0 : job.paused_due!, job.paused_at, ['paused'])) throw new UserError(409, 'This job has already finished.');
      console.log(`job ${id}: customer confirmed arrival from the tap, result ${result}`);
      return { result };
    }
    const r = db.prepare("UPDATE jobs SET state = ?, not_here_at = ? WHERE id = ? AND state = 'paused'").run(t > job.closes_at! ? 'late' : 'accepted', t, id);
    if (Number(r.changes) !== 1) throw new UserError(409, 'This job has already finished.');
    console.log(`job ${id}: customer said the technician is not here; the clock runs again`);
    return { result: null };
  });
}

// ───────────────────────── running late ─────────────────────────
/** The technician asks, once, for the arrival time to move later by 1 to 60 minutes. Nothing about the bond changes. */
export function requestLate(techToken: string, minutes: unknown): void {
  tx(() => {
    const job = q.jobByToken(techToken);
    if (!job) throw new UserError(404, 'No such job.');
    if (job.state === 'offered' || job.state === 'locking') throw new UserError(409, "The customer hasn't accepted yet.");
    if (job.state === 'paused') throw new UserError(409, "You've told the customer you're here, so there is no time to ask for now.");
    if (!LIVE.includes(job.state)) throw new UserError(409, 'This job has already finished.');
    const t = now();
    if (job.state === 'late' || t >= job.closes_at!) throw new UserError(409, 'The arrival window has already closed, so it is too late to ask for more time. The original time stands.');
    if (job.late_status) throw new UserError(409, 'You can ask for more time only once per job.');
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 1 || m > 60) throw new UserError(400, 'Ask for between 1 and 60 more minutes.');
    const delta = m * 60_000;
    if (job.closes_at! + delta + afterCloseMs(INTERVAL_MS[job.pay_every]) > job.created_at + config.maxJobMs)
      throw new UserError(400, 'That would push the job past the 12-hour limit: a job must be able to finish within 12 hours of locking the bond. Ask for less time.');
    const r = db.prepare("UPDATE jobs SET late_status = 'pending', late_delta_ms = ?, late_asked_at = ? WHERE id = ? AND state = 'accepted' AND late_status IS NULL").run(delta, t, job.id);
    if (Number(r.changes) !== 1) throw new UserError(409, 'This job has changed. Look at it again.');
    console.log(`job ${job.id}: technician asked for ${m} more minutes`);
  });
}

/** The customer answers a running-late request before the original window closes. Accepting moves the time; nothing else changes. */
export function answerLate(id: string, secret: string | undefined, accept: unknown): void {
  if (typeof accept !== 'boolean') throw new UserError(400, 'Accept or refuse.');
  tx(() => {
    const job = needCustomer(q.job(id), secret);
    if (job.late_status !== 'pending') throw new UserError(409, job.late_status === 'lapsed' ? 'The time to answer has passed, so the original time stands.' : "There's no request to answer.");
    if (job.state !== 'accepted') throw new UserError(409, 'This job has already moved on, so the original time stands.');
    if (now() >= job.closes_at!) throw new UserError(410, 'The original time has passed, so it can no longer be moved. The original time stands.');
    const r = accept
      ? db.prepare("UPDATE jobs SET orig_closes_at = closes_at, closes_at = closes_at + late_delta_ms, late_status = 'accepted' WHERE id = ? AND state = 'accepted' AND late_status = 'pending'").run(id)
      : db.prepare("UPDATE jobs SET late_status = 'refused' WHERE id = ? AND state = 'accepted' AND late_status = 'pending'").run(id);
    if (Number(r.changes) !== 1) throw new UserError(409, 'This job has changed. Look at it again.');
    console.log(`job ${id}: customer ${accept ? 'accepted' : 'refused'} the new time`);
  });
}

// ───────────────────────── cancel ─────────────────────────
/** What a cancel would leave paid if it were confirmed at `t`: whatever is due by then, or due at the tap while paused. Never below what is already moving. */
function stayPaidAt(job: Job, t: number): number {
  const due = job.state === 'paused' ? job.paused_due! : slicesDue(t - job.closes_at!, INTERVAL_MS[job.pay_every]);
  const committed = (db.prepare("SELECT COUNT(*) c FROM slices WHERE job_id = ? AND state IN ('paying','paid')").get(job.id) as { c: number }).c;
  return Math.min(SLICES, Math.max(due, committed));
}

/**
 * The customer who accepted cancels, until arrival is confirmed. Counted when they confirm, in the same step that records it:
 * slices due by then stay paid, the rest return. Only the browser that accepted can do this (the server checks the secret).
 * A second tap after it worked gets the same answer, not an error.
 */
export function cancel(id: string, secret: string | undefined): { result: string } {
  return tx(() => {
    const job = needCustomer(q.job(id), secret);
    if (job.result === 'cancelled') return { result: 'cancelled' };
    if (!LIVE.includes(job.state)) throw new UserError(409, job.arrived_at ? "The tradesperson's arrival has already been confirmed, so this job can't be cancelled now." : 'This job has already finished.');
    const pay = stayPaidAt(job, now());
    if (!finalizeIn(id, 'cancelled', pay, null, LIVE)) throw new UserError(409, 'This job has already finished.');
    console.log(`job ${id}: cancelled by the customer, ${pay} slices stay paid`);
    return { result: 'cancelled' };
  });
}

// ───────────────────────── views ─────────────────────────
function sliceView(id: string) {
  return q.slices(id).map((s) => ({ n: s.n, state: s.state === 'locking' ? 'held' : s.state, hash: s.hash, lost: s.lost === 1 }));
}
/** The running-late request as people see it. A pending request lapses at the original time, whether or not the tick has noticed yet. */
function lateView(job: Job, t: number) {
  if (!job.late_status) return null;
  const status = job.late_status === 'pending' && (job.state !== 'accepted' || t >= job.closes_at!) ? 'lapsed' : job.late_status;
  return {
    status, askedAt: job.late_asked_at, moveMs: job.late_delta_ms,
    originalClosesAt: status === 'accepted' ? job.orig_closes_at : job.closes_at,
    newClosesAt: status === 'pending' ? job.closes_at! + job.late_delta_ms! : status === 'accepted' ? job.closes_at : null,
  };
}
function summary(job: Job, slices: ReturnType<typeof sliceView>) {
  const t = now();
  const every = INTERVAL_MS[job.pay_every];
  const lateMs = job.closes_at ? Math.max(0, (job.arrived_at ?? t) - job.closes_at) : 0;
  const paused = job.state === 'paused';
  return {
    id: job.id, state: job.state, result: job.result, techName: job.tech_name, customerName: job.customer_name,
    payEvery: job.pay_every, payEveryLabel: job.pay_every === 'minute' ? 'every minute' : 'every 10 seconds',
    windowKind: job.window_kind, windowMinutes: job.window_minutes,
    closesAt: job.closes_at, offeredAt: job.offered_at, acceptedAt: job.accepted_at, arrivedAt: job.arrived_at, endedBy: job.ended_by, serverNow: t,
    bond: BOND_CKB, due: paused ? job.paused_due : slicesDue(lateMs, every), downtimeMs: job.downtime_ms, payCount: job.pay_count,
    pausedAt: job.paused_at, answerBy: paused ? job.answer_by : null, pauseUsed: job.pause_used === 1, notHereAt: job.not_here_at,
    lateRequest: lateView(job, t),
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
  // Before accepting, the customer is told how long they would have to answer an "I'm here".
  if (job.state === 'offered') return { ...summary(job, slices), viewer: 'visitor' as const, answerAfterCloseMs: settings.num('answer_after_close_ms') };
  if (!mine) {
    // Someone without the accepting browser's cookie: no code, no live detail.
    const active = LIVE.includes(job.state);
    // Once an offer nobody accepted has closed, whoever holds the link is told what happened. An accepted job's outcome is not.
    const closed = !active && !job.accepted_at ? { endedBy: job.ended_by, offeredAt: job.offered_at } : {};
    return { id: job.id, state: active ? 'accepted_elsewhere' : job.state, result: job.accepted_at ? null : job.result, acceptedAt: job.accepted_at, ...closed, techName: job.tech_name, viewer: 'other' as const, serverNow: now() };
  }
  const active = LIVE.includes(job.state);
  const t = now();
  // What cancelling would leave paid if confirmed right now. Counted again, by the server, when they do confirm.
  const cancelNow = active ? { stayPaid: stayPaidAt(job, t), returned: SLICES - stayPaidAt(job, t) } : null;
  // `privatePath` goes only to a browser that proved it is the customer's, and only while the link still works.
  return { ...summary(job, slices), viewer: 'customer' as const, cancelNow, code: active ? currentCode(job.code_secret) : null, ...(active ? { privatePath: `/c/${job.id}#${custSecret}` } : {}) };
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
  if (job.state === 'paused') return n <= job.paused_due!; // paused: only what was due at the tap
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
    raiseAlert(`Vouch: slice ${n} of job ${jobId.slice(0, 4)} was owed to a customer but its lock was gone, so it could not be paid. It was returned to the tradesperson. Check the nodes.`);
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

async function processJob(row: Job) {
  // Read the job again, now: the copy the tick took a moment ago may be out of date (an arrival, a cancel, an answer or a
  // moved time can land while an earlier job was being paid). Everything up to the first await below uses this fresh copy.
  let job = q.job(row.id);
  if (!job) return;
  const t = now();
  const every = INTERVAL_MS[job.pay_every];
  if (job.state === 'paused') {
    if (t >= job.created_at + config.maxJobMs) {
      if (finalize(job.id, 'expired', job.paused_due!, null, ['paused'])) console.log(`job ${job.id}: 12-hour limit reached while paused, returning what is unpaid`);
    } else if (t >= job.answer_by!) {
      // The customer never answered: the technician said they were here, so what was due at the tap stays paid and the rest returns.
      if (finalize(job.id, 'unconfirmed', job.paused_due!, job.paused_at, ['paused'])) console.log(`job ${job.id}: nobody answered "I'm here" in time, result unconfirmed`);
    } else {
      // Paused: pay only what was already due at the tap.
      for (const s of q.slices(job.id)) if (s.n <= job.paused_due! && (s.state === 'held' || s.state === 'paying')) await paySlice(job, s);
      return;
    }
    job = q.job(job.id)!;
  } else if (job.state === 'accepted' || job.state === 'late') {
    const dueNow = slicesDue(t - job.closes_at!, every);
    if (t >= job.created_at + config.maxJobMs) {
      // 12 hours after locking: pay what was due, return everything else.
      if (finalize(job.id, 'expired', dueNow, null, ['accepted', 'late'])) console.log(`job ${job.id}: 12-hour limit reached, returning what is unpaid`);
      job = q.job(job.id)!;
    } else {
      // The original time came and nobody answered a running-late request: the original time stands and the request is spent.
      if (job.late_status === 'pending' && t >= job.closes_at!) db.prepare("UPDATE jobs SET late_status = 'lapsed' WHERE id = ? AND late_status = 'pending'").run(job.id);
      if (job.state === 'accepted' && t > job.closes_at!) db.prepare("UPDATE jobs SET state = 'late' WHERE id = ? AND state = 'accepted'").run(job.id);
      if (dueNow >= SLICES) {
        finalize(job.id, 'no_show', SLICES, null, ['accepted', 'late']);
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
    const jobs = db.prepare("SELECT * FROM jobs WHERE state IN ('accepted','late','paused','returning')").all() as Job[];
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
      for (const job of db.prepare("SELECT * FROM jobs WHERE state IN ('accepted','late','paused') AND closes_at IS NOT NULL").all() as Job[]) {
        const overlap = downtimeCharge(beat, t, job.closes_at!);
        // A paused job's customer couldn't answer while Vouch was down: they get the same time to answer back.
        const pausedGap = job.state === 'paused' ? Math.max(0, t - Math.max(beat, job.paused_at!)) : 0;
        if (overlap <= 0 && pausedGap <= 0) continue;
        const closesAt = job.closes_at! + overlap;
        db.prepare("UPDATE jobs SET closes_at = ?, downtime_ms = downtime_ms + ?, answer_by = CASE WHEN answer_by IS NULL THEN NULL ELSE MIN(answer_by + ?, created_at + ?) END, state = CASE WHEN state IN ('accepted','late') AND ? > ? THEN 'accepted' ELSE state END WHERE id = ?")
          .run(closesAt, overlap, pausedGap, config.maxJobMs, closesAt, t, job.id);
        console.log(`job ${job.id}: Vouch was down for ${Math.round((t - beat) / 1000)} s; ${Math.round(overlap / 1000)} s of it was after the window closed and is not charged`);
      }
    }
    settings.setMeta('heartbeat', String(t));
  });
}
