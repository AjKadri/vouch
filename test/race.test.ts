// The payment tick against an arrival (REVIEW.md, "The payment tick that starts just before an arrival").
// Nothing races in real time: the tick is held at an exact point and the clock is moved by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedJob, fresh, gate } from './helpers';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

/** Jobs A then B (the tick reads them in this order), both late at 10 s, B's slice 1 already paid. */
async function twoLateJobs() {
  const f = await fresh();
  const A = await acceptedJob(f);
  const B = await acceptedJob(f);
  const C = Math.max(A.closes, B.closes);
  vi.setSystemTime(C + 10_000);
  f.db.prepare("UPDATE jobs SET state = 'late' WHERE id IN (?, ?)").run(A.id, B.id);
  f.db.prepare("UPDATE slices SET state = 'paid' WHERE job_id = ? AND n = 1").run(B.id);
  f.db.prepare("INSERT INTO ledger (job_id, party, delta, reason, at) VALUES (?, 'customer', 1, 'slice 1 paid', ?)").run(B.id, Date.now());
  f.node.invoices.set(f.hashOf(B.id, 1), 'Paid');
  f.node.payments.set(f.hashOf(B.id, 1), 'Success');
  return { f, A, B, C };
}
async function finishWithTicks(f: Awaited<ReturnType<typeof fresh>>, id: string) {
  for (let i = 0; i < 12 && f.job(id).state !== 'done'; i++) {
    vi.setSystemTime(Date.now() + 6000); // retries are limited to one per 5 s
    await f.jobs.tick();
  }
  expect(f.job(id).state).toBe('done');
}

describe('a tick that began before an arrival', () => {
  it("does not pay a slice that fell due after the arrival, when it reaches the job with its old copy", async () => {
    const { f, A, B, C } = await twoLateJobs();
    const g = gate();
    let first = true;
    f.node.hooks.invoiceStatus = async (hash) => {
      if (first && hash === f.hashOf(A.id, 1)) { first = false; g.reach(); await g.wait; } // the tick is stuck on job A
    };
    vi.setSystemTime(C + 19_900); // B: 1 slice due
    const ticking = f.jobs.tick(); // reads A and B, then stops inside A
    await g.arrived;
    expect(f.jobs.arrive(B.techToken, B.code())).toEqual({ result: 'late' }); // B is now `returning`, pay_count 1
    vi.setSystemTime(C + 20_100); // B's slice 2 would now be due
    g.release();
    await ticking; // the tick reaches B with its old copy: still `late`, 2 slices due
    expect(f.job(B.id).pay_count).toBe(1);
    expect(f.node.settleCalls).not.toContain(f.hashOf(B.id, 2));
    await finishWithTicks(f, B.id);
    expect(f.slices(B.id).filter((s) => s.state === 'paid')).toHaveLength(1);
    expect(f.slices(B.id).filter((s) => s.state === 'returned')).toHaveLength(9);
    expect([f.ledger(B.id, 'customer'), f.ledger(B.id, 'tech')]).toEqual([1, 9]);
  });

  it('pays slice 2 when the arrival lands during its own check, because it was already due', async () => {
    const { f, B, C } = await twoLateJobs();
    const g = gate();
    f.node.hooks.invoiceStatus = async (hash) => {
      if (hash === f.hashOf(B.id, 2)) { f.node.hooks.invoiceStatus = undefined; g.reach(); await g.wait; }
    };
    vi.setSystemTime(C + 20_050); // slice 2 is due
    const ticking = f.jobs.tick();
    await g.arrived;
    vi.setSystemTime(C + 20_060);
    f.jobs.arrive(B.techToken, B.code());
    g.release();
    await ticking;
    await finishWithTicks(f, B.id);
    expect(f.job(B.id).pay_count).toBe(2);
    expect(f.slices(B.id).filter((s) => s.state === 'paid')).toHaveLength(2);
    expect(f.node.settleCalls.filter((h) => h === f.hashOf(B.id, 2))).toHaveLength(1);
  });

  it('keeps a slice paid when the arrival lands while its payment is being sent', async () => {
    const { f, B, C } = await twoLateJobs();
    const g = gate();
    f.node.hooks.settle = async (hash) => {
      if (hash === f.hashOf(B.id, 2)) { f.node.hooks.settle = undefined; g.reach(); await g.wait; }
    };
    vi.setSystemTime(C + 20_050);
    const ticking = f.jobs.tick();
    await g.arrived;
    vi.setSystemTime(C + 20_060);
    f.jobs.arrive(B.techToken, B.code());
    g.release();
    await ticking;
    await finishWithTicks(f, B.id);
    expect(f.job(B.id).pay_count).toBe(2);
    expect(f.node.settleCalls.filter((h) => h === f.hashOf(B.id, 2))).toHaveLength(1);
    expect([f.ledger(B.id, 'customer'), f.ledger(B.id, 'tech')]).toEqual([2, 8]);
  });
});

describe('Slice 5: arrival, "not here" and a due slice at once', () => {
  it('a paused job: the tick is held on a slice while "not here" and then the arrival code land. One final result, nothing paid twice', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { payEvery: 'minute', window: { kind: 'relative', minutes: 1 } });
    vi.setSystemTime(A.closes + 150_000);
    f.jobs.here(A.techToken); // 2 slices due at the tap
    const g = gate();
    f.node.hooks.invoiceStatus = async (hash) => {
      if (hash === f.hashOf(A.id, 2)) { f.node.hooks.invoiceStatus = undefined; g.reach(); await g.wait; }
    };
    const ticking = f.jobs.tick(); // stuck checking slice 2 of the paused job
    await g.arrived;
    vi.setSystemTime(A.closes + 250_000);
    f.jobs.answerHere(A.id, A.secret, 'not_here'); // the clock runs again: 4 due
    const code = A.code();
    expect(f.jobs.arrive(A.techToken, code)).toEqual({ result: 'late' }); // arrival at the same moment: 4 due, one result
    expect(() => f.jobs.answerHere(A.id, A.secret, 'yes')).toThrow(/finished|nothing to answer/);
    g.release();
    await ticking;
    await finishWithTicks(f, A.id);
    const paid = f.slices(A.id).filter((s) => s.state === 'paid').length, returned = f.slices(A.id).filter((s) => s.state === 'returned').length;
    expect([paid, returned, paid + returned]).toEqual([4, 6, 10]);
    expect([f.ledger(A.id, 'customer'), f.ledger(A.id, 'tech')]).toEqual([4, 6]);
    for (let n = 1; n <= 4; n++) expect(f.node.settleCalls.filter((h) => h === f.hashOf(A.id, n))).toHaveLength(1);
  });
});
