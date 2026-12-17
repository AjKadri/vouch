// One test per confirmed finding in REVIEW.md. Each was written to fail on the code as it was in commit 64357c4.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedJob, fresh, gate } from './helpers';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

const input = { techName: 'T', customerName: 'C', payEvery: 'minute', window: { kind: 'relative', minutes: 15 } } as const;
const status = async (p: () => unknown) => { try { await p(); return 0; } catch (e) { return (e as { status?: number }).status ?? -1; } };

describe('finding 1: nobody but the customer\'s own browser can touch an accepted job', () => {
  it('a browser that did not accept cannot cancel it, before or after the window closes', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    expect(await status(() => f.jobs.decline(A.id, undefined))).toBe(403);
    expect(await status(() => f.jobs.decline(A.id, 'someone-elses-secret'))).toBe(403);
    expect(f.job(A.id).state).toBe('accepted');
    vi.setSystemTime(A.closes + 30_000);
    await f.jobs.tick();
    expect(f.job(A.id).state).toBe('late');
    expect(await status(() => f.jobs.decline(A.id, undefined))).toBe(403);
    expect(f.job(A.id).state).toBe('late');
    expect(f.job(A.id).result).toBeNull();
    expect(f.slices(A.id).every((s) => s.state === 'held')).toBe(true);
    expect(f.ledger(A.id, 'tech')).toBe(0); // nothing came back
  });
  it('the accepting browser is sent to cancel(), and decline() changes nothing', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    expect(await status(() => f.jobs.decline(A.id, A.secret))).toBe(409);
    expect(f.job(A.id).state).toBe('accepted');
  });
  it('an offer nobody accepted can still be declined, as before', async () => {
    const f = await fresh();
    const { id } = await f.jobs.createJob({ ...input } as any);
    expect(f.jobs.decline(id, undefined)).toBeUndefined();
    expect(f.job(id).state).toBe('returning');
    expect(f.job(id).result).toBe('declined');
  });
  it('another browser sees no code and no cancel route in the data it gets', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const v = f.jobs.customerView(A.id, undefined) as any;
    expect(v.state).toBe('accepted_elsewhere');
    expect('code' in v).toBe(false);
    expect(JSON.stringify(v)).not.toContain(A.code());
  });
});

describe('finding 2: slow locking', () => {
  async function slowLock(f: Awaited<ReturnType<typeof fresh>>, fail: boolean) {
    const g = gate();
    f.node.hooks.lockSlice = async (_h, n) => {
      if (n === 6) { g.reach(); await g.wait; if (fail) throw new Error('node timed out'); }
    };
    const creating = f.jobs.createJob({ ...input } as any).then(() => 'offered', (e) => (e as Error).message);
    await g.arrived; // slices 1-5 are locked, 6 is stuck
    vi.setSystemTime(Date.now() + 121_000); // the job is now over 2 minutes old
    for (let i = 0; i < 3; i++) { await f.jobs.tick(); vi.setSystemTime(Date.now() + 6000); }
    return { g, creating };
  }
  it('a job still being locked is not abandoned by the sweep, and finishes locking', async () => {
    const f = await fresh();
    const { g, creating } = await slowLock(f, false);
    const id = (f.db.prepare('SELECT id FROM jobs').get() as { id: string }).id;
    expect(f.job(id).state).toBe('locking'); // not swept away
    g.release();
    expect(await creating).toBe('offered');
    expect(f.job(id).state).toBe('offered');
    expect(f.slices(id).every((s) => s.state === 'held')).toBe(true);
    expect(f.node.cancelCalls).toHaveLength(0);
    expect(f.node.locked).toBe(10);
  });
  it('a lock that then fails returns the bond exactly once, and nothing stays locked', async () => {
    const f = await fresh();
    const { g, creating } = await slowLock(f, true);
    const id = (f.db.prepare('SELECT id FROM jobs').get() as { id: string }).id;
    g.release();
    expect(await creating).toMatch(/couldn't lock the bond/);
    for (let i = 0; i < 12 && f.job(id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
    expect(f.job(id).state).toBe('done');
    expect(f.job(id).result).toBe('expired');
    expect(f.slices(id).every((s) => s.state === 'returned')).toBe(true);
    expect(f.ledger(id, 'tech')).toBe(10); // +10 test balance, -10 locked, +10 returned: once
    const stillLocked = [...f.node.invoices.values()].filter((s) => s === 'Received');
    expect(stillLocked).toHaveLength(0);
  });
});

describe('finding 3: time Vouch was running is not downtime', () => {
  // The timers the app runs. `startLoops` is the app's own wiring.
  it('a tick stuck on a slow node does not make a restart look like a long outage', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const f = await fresh();
    f.jobs.recoverOnStart(); // boot: first heartbeat
    const A = await acceptedJob(f, { payEvery: '10s' });
    vi.setSystemTime(A.closes + 10_500); // A is late, slice 1 due: the tick has work and will wait on the node
    const g = gate();
    f.node.hooks.invoiceStatus = async () => { g.reach(); await g.wait; }; // the node hangs
    const stop = f.jobs.startLoops();
    await vi.advanceTimersByTimeAsync(60_000); // a minute of Vouch running, with its tick stuck
    stop();
    await vi.advanceTimersByTimeAsync(1_000);
    f.jobs.recoverOnStart(); // someone restarts the app
    expect(f.job(A.id).downtime_ms).toBeLessThan(3000);
    g.release();
  });
});

describe('finding 5: recovery after downtime is all or nothing', () => {
  it('a crash between crediting downtime and saving the heartbeat does not credit it twice', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { payEvery: 'minute' });
    vi.setSystemTime(A.closes + 10_000);
    f.settings.setMeta('heartbeat', String(Date.now())); // last seen alive 10 s after the window closed
    vi.setSystemTime(A.closes + 130_000);
    const spy = vi.spyOn(f.settings, 'setMeta').mockImplementationOnce(() => { throw new Error('killed'); });
    expect(() => f.jobs.recoverOnStart()).toThrow('killed');
    spy.mockRestore();
    vi.setSystemTime(A.closes + 135_000); // the next start
    f.jobs.recoverOnStart();
    expect(f.job(A.id).downtime_ms).toBe(125_000); // from the last heartbeat to now, once
    expect(f.job(A.id).closes_at).toBe(A.closes + 125_000);
  });
});

describe('finding 8: a failing pass never stops the app', () => {
  it('an error in the tick is logged and the timers carry on', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const f = await fresh();
    const loose: unknown[] = [];
    const onRejection = (e: unknown) => loose.push(e);
    process.on('unhandledRejection', onRejection);
    const real = f.db.prepare.bind(f.db);
    vi.spyOn(f.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes("state IN ('accepted','late','paused','returning')")) throw new Error('database is locked');
      return real(sql);
    }) as never);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stop = f.jobs.startLoops();
    await vi.advanceTimersByTimeAsync(2_000);
    stop();
    await vi.advanceTimersByTimeAsync(10);
    process.off('unhandledRejection', onRejection);
    expect(loose).toHaveLength(0);
    expect(log.mock.calls.some((c) => String(c[0]).includes('database is locked'))).toBe(true);
    log.mockRestore();
  });
});
