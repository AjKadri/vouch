// Every way a job can end, driven through the app, then read the way each page reads it. Each page speaks to its reader.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fresh } from './helpers';
import { closedUnaccepted, customerEnding, customerHeading, techEnding } from '../src/web/endings';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

type F = Awaited<ReturnType<typeof fresh>>;
const S = 1000, M = 60_000;
const input = { techName: 'Aj', customerName: 'Bola', payEvery: 'minute', window: { kind: 'relative', minutes: 1 } };

async function offer(over: Record<string, unknown> = {}) {
  const f = await fresh();
  const made = await f.jobs.createJob({ ...input, ...over } as any);
  return { f, ...made };
}
async function accepted(over: Record<string, unknown> = {}) {
  const o = await offer(over);
  const secret = o.f.jobs.accept(o.id);
  const closes = o.f.job(o.id).closes_at as number;
  const code = (o.f.jobs.customerView(o.id, secret) as any).code;
  return { ...o, secret, closes, code };
}
const codeNow = (j: { f: F; id: string; secret: string }) => (j.f.jobs.customerView(j.id, j.secret) as any).code.value as string;

/** What the two pages show now: the technician's, and the customer's (with no cookie if they never accepted). */
function pages(j: { f: F; id: string; techToken: string; secret?: string }) {
  const t = j.f.jobs.techView(j.techToken) as any;
  const c = j.f.jobs.customerView(j.id, j.secret) as any;
  return { t, c, tech: techEnding(t, t.customerName), cust: customerEnding(c, c.techName), heading: customerHeading(true, c, c.techName) };
}

describe('an offer nobody accepted', () => {
  it('taken back by the technician: the customer is told exactly that, not that a job was completed', async () => {
    const j = await offer();
    j.f.jobs.withdraw(j.techToken);
    const p = pages(j);
    expect(p.c.viewer).toBe('other');
    expect(closedUnaccepted(p.c)).toBe(true);
    expect(p.cust).toBe("Aj took this offer back. Nothing was paid, and you don't need to do anything.");
    expect(p.heading).toBe("Aj's offer is closed");
    expect(p.tech).toBe('You took this offer back. Nothing was paid, and the whole bond is returned to you.');
  });
  it('declined by the customer', async () => {
    const j = await offer();
    j.f.jobs.decline(j.id, undefined);
    const p = pages(j);
    expect(p.cust).toBe("You declined this offer. Nothing was paid, and you don't need to do anything.");
    expect(p.tech).toBe('Bola declined your offer. Nothing was paid, and the whole bond is returned to you.');
  });
  it('expired', async () => {
    const j = await offer();
    vi.setSystemTime(Date.now() + 16 * M);
    await j.f.jobs.tick();
    const p = pages(j);
    expect(p.cust).toBe("This offer ran out before it was accepted. Nothing was paid, and you don't need to do anything.");
    expect(p.tech).toBe('Bola did not accept in time, so the offer expired. Nothing was paid, and the whole bond is returned to you.');
    expect(p.heading).toBe("Aj's offer is closed");
  });
});

describe('a job that was accepted', () => {
  it('on time', async () => {
    const j = await accepted();
    j.f.jobs.arrive(j.techToken, codeNow(j));
    const p = pages(j);
    expect(p.cust).toBe("Aj arrived on time, so nothing was paid to you. You don't need to do anything.");
    expect(p.tech).toBe('You arrived on time. The whole bond is returned to you.');
    expect(p.heading).toBe('Your job with Aj is over');
  });
  it('late, with payments', async () => {
    const j = await accepted();
    vi.setSystemTime(j.closes + 150 * S);
    j.f.jobs.arrive(j.techToken, codeNow(j));
    const p = pages(j);
    expect(p.cust).toBe('Aj arrived late, so you are paid for the time you waited.');
    expect(p.tech).toBe('You arrived late. Bola is paid for the time they waited, and the rest is returned to you.');
  });
  it('late, but before the first payment was due', async () => {
    const j = await accepted();
    vi.setSystemTime(j.closes + 5 * S);
    j.f.jobs.arrive(j.techToken, codeNow(j));
    const p = pages(j);
    expect(p.cust).toBe('Aj arrived late, but before the first payment was due, so nothing was paid to you.');
    expect(p.tech).toBe('You arrived late, but before the first payment was due, so the whole bond is returned to you.');
  });
  it('no-show: never arrived', async () => {
    const j = await accepted({ payEvery: '10s' });
    vi.setSystemTime(j.closes + 101 * S);
    await j.f.jobs.tick();
    const p = pages(j);
    expect(p.t.result).toBe('no_show');
    expect(p.cust).toBe('Aj did not arrive in time, so the whole bond is paid to you.');
    expect(p.tech).toBe('You did not arrive before every payment had fallen due, so the whole bond is paid to Bola. Nothing is returned to you.');
  });
  it('no-show: arrived after everything was due', async () => {
    const j = await accepted({ payEvery: '10s' });
    vi.setSystemTime(j.closes + 101 * S);
    j.f.jobs.arrive(j.techToken, codeNow(j));
    const p = pages(j);
    expect(p.cust).toBe('Aj arrived after every payment had fallen due, so the whole bond is paid to you.');
    expect(p.tech).toMatch(/^You arrived after every payment had fallen due/);
  });
  it('unconfirmed, with and without payments', async () => {
    for (const [tapAt, custWant, techWant] of [
      [150 * S, 'Aj said they had arrived and you did not answer in time. What had fallen due when they said it is paid to you; the rest went back to Aj.',
        'Bola did not answer in time after you tapped "I\'m here". What had fallen due when you tapped is paid to them; the rest is returned to you.'],
      [-10 * S, 'Aj said they had arrived and you did not answer in time. Nothing was paid to you; the whole bond went back to Aj.',
        'Bola did not answer in time after you tapped "I\'m here". Nothing was paid, and the whole bond is returned to you.'],
    ] as const) {
      const j = await accepted();
      vi.setSystemTime(j.closes + tapAt);
      j.f.jobs.here(j.techToken);
      vi.setSystemTime(j.closes + 20 * M);
      await j.f.jobs.tick();
      const p = pages(j);
      expect(p.t.result).toBe('unconfirmed');
      expect([p.cust, p.tech]).toEqual([custWant, techWant]);
    }
  });
  it('cancelled, with and without payments', async () => {
    for (const [at, custWant, techWant] of [
      [150 * S, 'You cancelled this job. What had fallen due by then is paid to you; the rest went back to Aj.',
        'Bola cancelled this job. What had fallen due by then is paid to them; the rest is returned to you.'],
      [-10 * S, 'You cancelled this job. Nothing was paid to you; the whole bond went back to Aj.',
        'Bola cancelled this job. Nothing was paid, and the whole bond is returned to you.'],
    ] as const) {
      const j = await accepted();
      vi.setSystemTime(j.closes + at);
      j.f.jobs.cancel(j.id, j.secret);
      const p = pages(j);
      expect([p.cust, p.tech]).toEqual([custWant, techWant]);
    }
  });
  it('ended by the 12-hour limit is not called an offer that ran out', async () => {
    const j = await accepted();
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    await j.f.jobs.tick();
    const p = pages(j);
    expect(p.t.result).toBe('expired');
    expect(p.cust).toMatch(/^This job reached its 12-hour limit before Aj's arrival was confirmed\./);
    expect(p.tech).toMatch(/^This job reached its 12-hour limit before your arrival was confirmed\./);
    expect(p.heading).toBe('Your job with Aj is over');
  });
  it('a browser that did not accept is not told how an accepted job ended', async () => {
    const j = await accepted();
    j.f.jobs.arrive(j.techToken, codeNow(j));
    const other = j.f.jobs.customerView(j.id, undefined) as any;
    expect(other).toMatchObject({ viewer: 'other', result: null });
    expect(closedUnaccepted(other)).toBe(false);
  });
  it('the heading says "will come to you" only while the job is open', () => {
    const e = { result: null, acceptedAt: 1 };
    expect(customerHeading(false, e, 'Aj')).toBe('Aj will come to you');
    expect(customerHeading(true, { ...e, result: 'late' }, 'Aj')).toBe('Your job with Aj is over');
  });
});

describe('a bond that never finished locking', () => {
  it('says nothing was held', () => {
    expect(techEnding({ result: 'expired', offeredAt: null, acceptedAt: null }, 'Bola')).toBe('The bond could not be locked, so nothing was held and nothing was paid.');
  });
});
