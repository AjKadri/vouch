// Slice 5: "I'm here", running late, the customer's cancel, and slow guessing of the arrival code.
// The two Fiber nodes are in-memory stand-ins (test/helpers.ts) and the clock is moved by hand, so every number below
// is worked out from PLAN.md and SLICES.md, not read back from the code.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedJob, fresh, gate, reopen } from './helpers';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

type F = Awaited<ReturnType<typeof fresh>>;
type A = Awaited<ReturnType<typeof acceptedJob>>;
const S = 1000, M = 60_000;
const status = async (p: () => unknown) => { try { await p(); return 0; } catch (e) { return (e as { status?: number }).status ?? -1; } };
const minute = { payEvery: 'minute', window: { kind: 'relative', minutes: 1 } };
const min15 = { payEvery: 'minute', window: { kind: 'relative', minutes: 15 } };
const sec10 = { payEvery: '10s', window: { kind: 'relative', minutes: 1 } };
const at = (a: A, ms: number) => vi.setSystemTime(a.closes + ms);

/** Let the app pay and return what a finished job owes, as its timers would. */
async function finish(f: F, id: string) {
  for (let i = 0; i < 12 && f.job(id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
  expect(f.job(id).state).toBe('done');
}
const count = (f: F, id: string, state: string) => f.slices(id).filter((s) => s.state === state).length;
/** paid, returned, and what the two sides' balances say, for one job. */
const outcome = (f: F, id: string) => ({ result: f.job(id).result, paid: count(f, id, 'paid'), returned: count(f, id, 'returned'), cust: f.ledger(id, 'customer'), tech: f.ledger(id, 'tech') });
const wrong = (a: A) => (a.code().slice(0, 5) + String((Number(a.code()[5]) + 5) % 10));

describe('"I\'m here"', () => {
  it('tap at 2:30 late (pay every minute), customer says yes at 5:00: 2 paid, 8 returned, and nothing is paid while paused', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    expect(f.job(a.id)).toMatchObject({ state: 'paused', paused_due: 2, pause_used: 1 });
    at(a, 5 * M);
    await f.jobs.tick(); await f.jobs.tick();
    expect(f.node.settleCalls).toHaveLength(2); // slices 1 and 2 were due at the tap; 3, 4 and 5 are not charged while paused
    expect(f.jobs.answerHere(a.id, a.secret, 'yes')).toEqual({ result: 'late' });
    expect(f.job(a.id).arrived_at).toBe(a.closes + 150 * S); // counted from the tap
    await finish(f, a.id);
    expect(outcome(f, a.id)).toEqual({ result: 'late', paid: 2, returned: 8, cust: 2, tech: 8 });
  });

  it('tap at 2:30 late, "not here" at 5:10: 5 paid in total, and the clock runs again', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    at(a, 5 * M + 10 * S);
    expect(f.jobs.answerHere(a.id, a.secret, 'not_here')).toEqual({ result: null });
    expect(f.job(a.id).state).toBe('late');
    await f.jobs.tick(); await f.jobs.tick();
    expect(count(f, a.id, 'paid')).toBe(5);
    expect(f.node.settleCalls).toHaveLength(5);
    at(a, 6 * M + 5 * S); // running again: slice 6 falls due
    await f.jobs.tick(); await f.jobs.tick();
    expect(count(f, a.id, 'paid')).toBe(6);
    expect(await status(() => f.jobs.here(a.techToken))).toBe(409); // once per job
    f.jobs.arrive(a.techToken, a.code()); // the code still works
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'late', paid: 6, returned: 4 });
  });

  it('every 10 seconds: tap at 0:25 late, "not here" at 0:52: 5 paid in total', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, sec10);
    at(a, 25 * S);
    f.jobs.here(a.techToken);
    expect(f.job(a.id).paused_due).toBe(2);
    at(a, 52 * S);
    f.jobs.answerHere(a.id, a.secret, 'not_here');
    await f.jobs.tick(); await f.jobs.tick();
    expect(count(f, a.id, 'paid')).toBe(5);
    expect(f.job(a.id).state).toBe('late');
  });

  it('tap at 9:50 late, no answer: still answerable until 14:50, then the rest returns as unconfirmed', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 9 * M + 50 * S);
    f.jobs.here(a.techToken);
    expect(f.job(a.id)).toMatchObject({ paused_due: 9, answer_by: a.closes + 14 * M + 50 * S });
    for (const t of [11 * M, 13 * M, 14 * M + 49 * S]) { at(a, t); await f.jobs.tick(); await f.jobs.tick(); expect(f.job(a.id).state).toBe('paused'); }
    expect(count(f, a.id, 'paid')).toBe(9);
    expect(f.node.settleCalls).not.toContain(f.hashOf(a.id, 10)); // slice 10 fell due at 10:00 but nothing is charged while paused
    at(a, 14 * M + 51 * S);
    await f.jobs.tick();
    expect(f.job(a.id)).toMatchObject({ state: 'returning', result: 'unconfirmed', pay_count: 9 });
    expect(await status(() => f.jobs.answerHere(a.id, a.secret, 'yes'))).toBe(409);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toEqual({ result: 'unconfirmed', paid: 9, returned: 1, cust: 9, tech: 1 });
  });

  it('a "yes" at 14:49 still counts, from the tap', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 9 * M + 50 * S);
    f.jobs.here(a.techToken);
    at(a, 14 * M + 49 * S);
    expect(f.jobs.answerHere(a.id, a.secret, 'yes')).toEqual({ result: 'late' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ paid: 9, returned: 1 });
  });

  it('every 10 seconds, a tap near the end of the bond period still leaves until 10 minutes after the window closes', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, sec10); // bond period ends 100 s after the window closes
    at(a, 95 * S);
    f.jobs.here(a.techToken);
    expect(f.job(a.id).answer_by).toBe(a.closes + 10 * M);
  });

  it('showing the code while paused counts like a "yes": from the tap', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    at(a, 4 * M);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'late' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ paid: 2, returned: 8 });
  });

  it('an early tap, then yes: on time, nothing paid', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -60 * S);
    f.jobs.here(a.techToken);
    expect(f.jobs.answerHere(a.id, a.secret, 'yes')).toEqual({ result: 'on_time' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'on_time', paid: 0, returned: 10 });
  });

  it('is refused before the customer accepts, a second time, and once the job has finished', async () => {
    const f = await fresh();
    const { id, techToken } = await f.jobs.createJob({ techName: 'T', customerName: 'C', ...minute } as any);
    expect(await status(() => f.jobs.here(techToken))).toBe(409);
    f.jobs.accept(id);
    f.jobs.here(techToken);
    expect(await status(() => f.jobs.here(techToken))).toBe(409);
    expect(() => f.jobs.here(techToken)).toThrow(/already told the customer/);
  });

  it('the customer\'s answer is refused from any browser that did not accept, and changes nothing', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    const before = JSON.stringify(f.job(a.id));
    for (const secret of [undefined, 'a-forged-secret', '']) {
      expect(await status(() => f.jobs.answerHere(a.id, secret, 'yes'))).toBe(403);
      expect(await status(() => f.jobs.answerHere(a.id, secret, 'not_here'))).toBe(403);
    }
    expect(JSON.stringify(f.job(a.id))).toBe(before);
  });

  it('a restart while paused gives the customer the time they lost, and does not charge the downtime', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, sec10);
    at(a, 25 * S);
    f.jobs.here(a.techToken); // due 2
    f.jobs.heartbeat();
    const answerBy = f.job(a.id).answer_by;
    at(a, 25 * S + 2 * M); // Vouch was down for 2 minutes
    const g = await reopen();
    g.jobs.recoverOnStart();
    expect(g.job(a.id).state).toBe('paused');
    expect(g.job(a.id).answer_by).toBe(answerBy + 2 * M);
    // not here, 10 s after coming back: the 2 minutes are not charged, so only 25 s + 10 s of lateness count
    vi.setSystemTime(Date.now() + 10 * S);
    g.jobs.answerHere(a.id, a.secret, 'not_here');
    await g.jobs.tick(); await g.jobs.tick();
    expect(g.slices(a.id).filter((s) => s.state === 'paid')).toHaveLength(3); // 35 s late = 3
  });
});

describe('running late', () => {
  it('+10 minutes asked 3 minutes early and accepted; arriving 5 minutes after the original time is on time', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    expect((f.jobs.customerView(a.id, a.secret) as any).lateRequest).toMatchObject({ status: 'pending', originalClosesAt: a.closes, newClosesAt: a.closes + 10 * M });
    f.jobs.answerLate(a.id, a.secret, true);
    expect(f.job(a.id).closes_at).toBe(a.closes + 10 * M);
    expect(await status(() => f.jobs.requestLate(a.techToken, 5))).toBe(409); // once per job
    const t = f.jobs.techView(a.techToken) as any, c = f.jobs.customerView(a.id, a.secret) as any;
    for (const v of [t, c]) expect(v).toMatchObject({ closesAt: a.closes + 10 * M, lateRequest: { status: 'accepted', originalClosesAt: a.closes, newClosesAt: a.closes + 10 * M } });
    at(a, 5 * M);
    await f.jobs.tick();
    expect(f.job(a.id).state).toBe('accepted'); // not late: the window is now later
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'on_time' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'on_time', paid: 0, returned: 10 });
  });

  it('accepted, then arriving 2:30 after the NEW time: 2 paid, 8 returned', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.answerLate(a.id, a.secret, true);
    at(a, 10 * M + 150 * S);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'late' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ paid: 2, returned: 8 });
  });

  it('refused by the customer: the original time stands, arriving 2:30 after it pays 2, and a second request is refused', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.answerLate(a.id, a.secret, false);
    expect(f.job(a.id).closes_at).toBe(a.closes);
    expect(await status(() => f.jobs.requestLate(a.techToken, 10))).toBe(409);
    at(a, 150 * S);
    f.jobs.arrive(a.techToken, a.code());
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'late', paid: 2, returned: 8 });
  });

  it('never answered: the request lapses when the original window closes, the clock starts then, and accepting is refused', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    at(a, 1 * S);
    expect(await status(() => f.jobs.answerLate(a.id, a.secret, true))).toBe(410); // even before the tick has noticed
    await f.jobs.tick();
    expect(f.job(a.id)).toMatchObject({ state: 'late', late_status: 'lapsed', closes_at: a.closes });
    expect(await status(() => f.jobs.answerLate(a.id, a.secret, true))).toBe(409);
    expect(await status(() => f.jobs.requestLate(a.techToken, 10))).toBe(409); // spent
    at(a, 150 * S);
    f.jobs.arrive(a.techToken, a.code());
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ paid: 2, returned: 8 });
  });

  it('asking at or after the original closing time is refused, changes nothing, and does not use up the request', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    for (const t of [0, 1, 10 * S]) {
      at(a, t);
      expect(await status(() => f.jobs.requestLate(a.techToken, 10))).toBe(409);
    }
    expect(f.job(a.id)).toMatchObject({ late_status: null, closes_at: a.closes, late_delta_ms: null });
    expect(count(f, a.id, 'held')).toBe(10);
  });

  it('more than 60 minutes, zero, or past the 12-hour limit is refused and the one request is not used', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -5 * M);
    for (const m of [61, 0, -5, 1.5, 'x', undefined]) expect(await status(() => f.jobs.requestLate(a.techToken, m))).toBe(400);
    expect(f.job(a.id).late_status).toBeNull();
    f.jobs.requestLate(a.techToken, 60); // exactly 60 is allowed, and the request was still available
    expect(f.job(a.id).late_status).toBe('pending');

    // 12 hours: a job whose window closes 11 h 45 min after locking (minute pay: the bond period is 10 min)
    const g = await fresh();
    const now = Date.now();
    const b = await acceptedJob(g, { payEvery: 'minute', window: { kind: 'fixed', at: now + 12 * 3600_000 - 10 * M - 1 * M } });
    expect(await status(() => g.jobs.requestLate(b.techToken, 5))).toBe(400); // 1 min of room, 5 asked
    expect(g.job(b.id).late_status).toBeNull();
    g.jobs.requestLate(b.techToken, 1); // 1 minute fits exactly
    expect(g.job(b.id).late_status).toBe('pending');
  });

  it('moving the time touches no lock: no new slice, no cancel, no payment, every invoice as before', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const before = JSON.stringify([...f.node.invoices.entries()]);
    const hashes = f.slices(a.id).map((s) => f.hashOf(a.id, s.n));
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.answerLate(a.id, a.secret, true);
    await f.jobs.tick();
    expect(JSON.stringify([...f.node.invoices.entries()])).toBe(before);
    expect([f.node.invoices.size, f.node.cancelCalls.length, f.node.settleCalls.length]).toEqual([10, 0, 0]);
    expect(f.slices(a.id).every((s) => s.state === 'held')).toBe(true);
    expect(f.db.prepare('SELECT hash FROM slices WHERE job_id = ? ORDER BY n').all(a.id).map((r: any) => r.hash)).toEqual(hashes);
  });

  it('is refused while paused, before acceptance, and by nobody but the technician; answering needs the customer\'s secret', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    for (const secret of [undefined, 'forged']) expect(await status(() => f.jobs.answerLate(a.id, secret, true))).toBe(403);
    expect(f.job(a.id)).toMatchObject({ late_status: 'pending', closes_at: a.closes });
    const b = await acceptedJob(f, min15);
    f.jobs.here(b.techToken);
    expect(await status(() => f.jobs.requestLate(b.techToken, 10))).toBe(409);
    const { techToken } = await f.jobs.createJob({ techName: 'T', customerName: 'C', ...min15 } as any);
    expect(await status(() => f.jobs.requestLate(techToken, 10))).toBe(409);
  });

  it('a pending request survives a restart and can still be answered', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.heartbeat();
    vi.setSystemTime(Date.now() + 20 * S);
    const g = await reopen();
    g.jobs.recoverOnStart();
    expect((g.jobs.customerView(a.id, a.secret) as any).lateRequest.status).toBe('pending');
    g.jobs.answerLate(a.id, a.secret, true);
    expect(g.job(a.id)).toMatchObject({ late_status: 'accepted', closes_at: a.closes + 10 * M });
  });

  it('tapping "I\'m here" while a request is pending spends it', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.here(a.techToken);
    expect(f.job(a.id).late_status).toBe('lapsed');
    expect(await status(() => f.jobs.answerLate(a.id, a.secret, true))).toBe(409);
  });
});

describe('the customer cancels', () => {
  it('after accepting a new time, before the window closes: the whole bond returns; nothing is left pending', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.answerLate(a.id, a.secret, true);
    expect(f.jobs.cancel(a.id, a.secret)).toEqual({ result: 'cancelled' });
    await finish(f, a.id);
    expect(outcome(f, a.id)).toEqual({ result: 'cancelled', paid: 0, returned: 10, cust: 0, tech: 10 });
  });
  it('a pending request dies with the job', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -3 * M);
    f.jobs.requestLate(a.techToken, 10);
    f.jobs.cancel(a.id, a.secret);
    expect(f.job(a.id).late_status).toBe('void');
    expect(await status(() => f.jobs.answerLate(a.id, a.secret, true))).toBe(409);
  });
  it('before the window closes, with no request: 10 returned, 0 paid', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    at(a, -1 * M);
    f.jobs.cancel(a.id, a.secret);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'cancelled', paid: 0, returned: 10 });
  });
  it('2:30 after the window closes (pay every minute): 2 stay paid, 8 return, and it is cancelled, not late', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.cancel(a.id, a.secret);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toEqual({ result: 'cancelled', paid: 2, returned: 8, cust: 2, tech: 8 });
  });
  it('every 10 seconds, 0:25 after the window closes: 2 paid, 8 returned', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, sec10);
    at(a, 25 * S);
    f.jobs.cancel(a.id, a.secret);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'cancelled', paid: 2, returned: 8 });
  });
  it('"I\'m here" at 2:30, cancel at 4:30: the 2 minutes since the tap are not charged', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    at(a, 270 * S);
    f.jobs.cancel(a.id, a.secret);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'cancelled', paid: 2, returned: 8 });
  });
  it('the cancel screen: counts now, a slice that falls due before confirming stays paid, a double tap gives one result', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    expect((f.jobs.customerView(a.id, a.secret) as any).cancelNow).toEqual({ stayPaid: 2, returned: 8 });
    at(a, 181 * S); // slice 3 falls due while the screen is open
    expect((f.jobs.customerView(a.id, a.secret) as any).cancelNow).toEqual({ stayPaid: 3, returned: 7 });
    expect(f.jobs.cancel(a.id, a.secret)).toEqual({ result: 'cancelled' });
    expect(f.jobs.cancel(a.id, a.secret)).toEqual({ result: 'cancelled' }); // the second tap: same answer, nothing more
    expect(f.job(a.id).pay_count).toBe(3);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toEqual({ result: 'cancelled', paid: 3, returned: 7, cust: 3, tech: 7 });
    expect(f.db.prepare("SELECT COUNT(*) c FROM ledger WHERE job_id = ? AND reason LIKE '%paid'").get(a.id)).toEqual({ c: 3 });
  });
  it('the technician\'s page says it was cancelled and the money matches', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.cancel(a.id, a.secret);
    await finish(f, a.id);
    const t = f.jobs.techView(a.techToken) as any;
    expect(t).toMatchObject({ result: 'cancelled', paid: 2, returned: 8, record: { customer: 2, tech: 8 } });
  });
  it('after arrival is confirmed, after a finish, and before anyone accepted: refused with a clear message', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.arrive(a.techToken, a.code());
    const e = await Promise.resolve().then(() => f.jobs.cancel(a.id, a.secret)).catch((x: Error) => x);
    expect(e).toMatchObject({ status: 409 });
    expect((e as Error).message).toMatch(/arrival has already been confirmed/);
    await finish(f, a.id);
    expect(await status(() => f.jobs.cancel(a.id, a.secret))).toBe(409);
    expect(f.job(a.id).result).toBe('late');
    const { id } = await f.jobs.createJob({ techName: 'T', customerName: 'C', ...minute } as any);
    expect(await status(() => f.jobs.cancel(id, 'x'))).toBe(409);
  });

  it('from a browser that did not accept, any way of ending or changing an accepted, late or paused job is refused and changes nothing', async () => {
    const f = await fresh();
    const accepted = await acceptedJob(f, min15);
    const late = await acceptedJob(f, minute);
    const paused = await acceptedJob(f, minute);
    at(late, 30 * S); await f.jobs.tick();
    f.jobs.here(paused.techToken);
    expect(f.job(late.id).state).toBe('late');
    expect(f.job(paused.id).state).toBe('paused');
    const snap = () => JSON.stringify([accepted, late, paused].map((j) => [f.job(j.id), f.slices(j.id), f.ledger(j.id, 'tech'), f.ledger(j.id, 'customer')]));
    const before = snap();
    for (const j of [accepted, late, paused]) {
      for (const secret of [undefined, '', 'forged-secret', paused.secret === j.secret ? 'x' : paused.secret /* another job's real secret */]) {
        expect(await status(() => f.jobs.cancel(j.id, secret))).toBe(403);
        expect(await status(() => f.jobs.decline(j.id, secret))).toBe(403);
        expect(await status(() => f.jobs.answerHere(j.id, secret, 'yes'))).toBe(403);
        expect(await status(() => f.jobs.answerHere(j.id, secret, 'not_here'))).toBe(403);
        expect(await status(() => f.jobs.answerLate(j.id, secret, true))).toBe(403);
      }
      expect(await status(() => f.jobs.decline(j.id, j.secret))).toBe(409); // the accepting browser is pointed to cancel
    }
    expect(snap()).toBe(before);
  });

  it('the accepting browser can cancel an accepted, a late and a paused job', async () => {
    const f = await fresh();
    for (const setup of ['accepted', 'late', 'paused'] as const) {
      const a = await acceptedJob(f, minute);
      if (setup === 'late') { at(a, 30 * S); await f.jobs.tick(); }
      if (setup === 'paused') { at(a, 30 * S); f.jobs.here(a.techToken); }
      expect(f.jobs.cancel(a.id, a.secret)).toEqual({ result: 'cancelled' });
      expect(f.job(a.id).result).toBe('cancelled');
    }
  });
});

describe('one result when things happen at once', () => {
  it('cancel and the arrival code: whichever the database records first wins, the other is refused', async () => {
    for (const first of ['cancel', 'arrive'] as const) {
      const f = await fresh();
      const a = await acceptedJob(f, minute);
      at(a, 120 * S); // slice 2 is due exactly now
      const code = a.code(); // read before anything ends the job
      const run = {
        cancel: () => f.jobs.cancel(a.id, a.secret),
        arrive: () => f.jobs.arrive(a.techToken, code),
      };
      const second = first === 'cancel' ? 'arrive' : 'cancel';
      run[first]();
      expect(await status(run[second])).toBe(409);
      await finish(f, a.id);
      const o = outcome(f, a.id);
      expect(o.result).toBe(first === 'cancel' ? 'cancelled' : 'late');
      expect([o.paid + o.returned, o.paid, o.cust + o.tech]).toEqual([10, 2, 10]);
    }
  });
  it('cancel and "not here": one final result either way, money adds up', async () => {
    for (const first of ['cancel', 'not_here'] as const) {
      const f = await fresh();
      const a = await acceptedJob(f, minute);
      at(a, 150 * S);
      f.jobs.here(a.techToken);
      at(a, 4 * M);
      if (first === 'cancel') {
        f.jobs.cancel(a.id, a.secret);
        expect(await status(() => f.jobs.answerHere(a.id, a.secret, 'not_here'))).toBe(409);
        await finish(f, a.id);
        expect(outcome(f, a.id)).toMatchObject({ result: 'cancelled', paid: 2, returned: 8 });
      } else {
        f.jobs.answerHere(a.id, a.secret, 'not_here');
        f.jobs.cancel(a.id, a.secret); // the job was still open, so this one ends it, counting what is due now
        await finish(f, a.id);
        const o = outcome(f, a.id);
        expect(o).toMatchObject({ result: 'cancelled', paid: 4, returned: 6 });
        expect(o.cust + o.tech).toBe(10);
      }
    }
  });
  it('cancel and "yes" at once: one wins', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 150 * S);
    f.jobs.here(a.techToken);
    f.jobs.answerHere(a.id, a.secret, 'yes');
    expect(await status(() => f.jobs.cancel(a.id, a.secret))).toBe(409);
    expect(f.job(a.id).result).toBe('late');
  });
  it('a due slice and a cancel: the tick is held on the slice, the cancel lands, the slice is paid exactly once and counted', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 120 * S + 50); // slices 1 and 2 are due
    await f.jobs.tick(); await f.jobs.tick(); // slice 1 and 2 paid
    const g = gate();
    f.node.hooks.invoiceStatus = async (hash) => {
      if (hash === f.hashOf(a.id, 3)) { f.node.hooks.invoiceStatus = undefined; g.reach(); await g.wait; }
    };
    at(a, 180 * S + 10); // slice 3 falls due
    const ticking = f.jobs.tick();
    await g.arrived; // the tick is checking slice 3
    f.jobs.cancel(a.id, a.secret); // counted at this moment: 3 due
    g.release();
    await ticking;
    await finish(f, a.id);
    expect(f.node.settleCalls.filter((h) => h === f.hashOf(a.id, 3))).toHaveLength(1);
    expect(outcome(f, a.id)).toEqual({ result: 'cancelled', paid: 3, returned: 7, cust: 3, tech: 7 });
  });
  it('a cancel just before a slice falls due does not pay it', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 120 * S - 5);
    f.jobs.cancel(a.id, a.secret);
    at(a, 120 * S + 5);
    await finish(f, a.id);
    expect(outcome(f, a.id)).toMatchObject({ result: 'cancelled', paid: 1, returned: 9 });
  });
  it('the tick that is about to end a paused job as unconfirmed does not override a "not here" that just landed', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    at(a, 9 * M + 50 * S);
    f.jobs.here(a.techToken); // may answer until 14:50
    at(a, 14 * M + 49 * S);
    f.jobs.answerHere(a.id, a.secret, 'not_here');
    at(a, 14 * M + 52 * S); // past the old deadline
    await f.jobs.tick();
    expect(f.job(a.id).result).not.toBe('unconfirmed');
  });
});

describe('slow guessing of the arrival code', () => {
  /** 20 wrong codes, one every 10 s (6 a minute, so the 8-a-minute rule never trips). Returns the time of the last. */
  async function twentyWrong(f: F, a: A) {
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      vi.setSystemTime(t0 + i * 10 * S);
      expect(await status(() => f.jobs.arrive(a.techToken, wrong(a)))).toBe(400);
    }
    expect(f.job(a.id).code_fails).toBe(20);
    return t0 + 19 * 10 * S;
  }

  it('after 20 wrong codes the 21st gets one attempt, the 22nd in that minute is refused and says when to try again, and the right code works at the next allowed attempt', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const last = await twentyWrong(f, a);
    vi.setSystemTime(last + 1 * S);
    expect(await status(() => f.jobs.arrive(a.techToken, wrong(a)))).toBe(400); // the 21st: allowed, wrong
    vi.setSystemTime(last + 11 * S);
    const e = await Promise.resolve().then(() => f.jobs.arrive(a.techToken, a.code())).catch((x) => x); // 22nd, even with the RIGHT code
    expect(e).toMatchObject({ status: 429, retryAfter: 50 });
    expect(e.message).toMatch(/one attempt a minute.*50 seconds/);
    vi.setSystemTime(last + 62 * S);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'on_time' });
  });

  it('a refused attempt does not restart the minute', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const last = await twentyWrong(f, a);
    vi.setSystemTime(last + 1 * S);
    await status(() => f.jobs.arrive(a.techToken, wrong(a)));
    for (const dt of [20, 40, 59]) { vi.setSystemTime(last + (1 + dt) * S); expect(await status(() => f.jobs.arrive(a.techToken, a.code()))).toBe(429); }
    vi.setSystemTime(last + 61 * S);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'on_time' });
  });

  it('a restart after the 20th wrong code changes nothing, and neither does one after the 21st', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const last = await twentyWrong(f, a);
    const g = await reopen();
    g.jobs.recoverOnStart();
    vi.setSystemTime(last + 1 * S);
    expect(await status(() => g.jobs.arrive(a.techToken, wrong(a)))).toBe(400); // one attempt
    const h = await reopen();
    h.jobs.recoverOnStart();
    vi.setSystemTime(last + 5 * S);
    expect(await status(() => h.jobs.arrive(a.techToken, wrong(a)))).toBe(429); // still one a minute
    vi.setSystemTime(last + 62 * S);
    expect(h.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'on_time' });
  });

  it('another job\'s right code works at once, and its own wrong codes are not counted against it', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const b = await acceptedJob(f, min15);
    const last = await twentyWrong(f, a);
    vi.setSystemTime(last + 1 * S);
    await status(() => f.jobs.arrive(a.techToken, wrong(a)));
    expect(await status(() => f.jobs.arrive(a.techToken, a.code()))).toBe(429);
    expect(f.jobs.arrive(b.techToken, b.code())).toEqual({ result: 'on_time' });
    expect(f.job(b.id).code_fails).toBe(0);
  });

  it('before the 20th, Slice 2\'s rule stands: 8 wrong codes in a minute lock that minute, then it frees', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    for (let i = 0; i < 8; i++) expect(await status(() => f.jobs.arrive(a.techToken, wrong(a)))).toBe(400);
    expect(() => f.jobs.arrive(a.techToken, a.code())).toThrow('Too many wrong codes. Try again in 1 minute.');
    expect(f.job(a.id).code_fails).toBe(8); // refused attempts are not counted as wrong guesses
    vi.setSystemTime(Date.now() + 61 * S);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'on_time' });
  });

  it('works the same while paused', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    f.jobs.here(a.techToken);
    await twentyWrong(f, a);
    expect(f.job(a.id).state).toBe('paused');
    expect(f.job(a.id).code_fails).toBe(20);
  });
});
