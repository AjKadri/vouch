// One block for each finding in the second review of the money code, plus the "tradesperson" wording.
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedJob, fresh, reopen } from './helpers';

// The customer page is drawn for real; only the polling is replaced, by a view the real server code produced.
vi.mock('../src/web/api', async (orig) => ({
  ...(await orig<typeof import('../src/web/api')>()),
  usePoll: () => ({ data: (globalThis as any).__page, error: '', now: () => Date.now(), reload: () => {} }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('location', { origin: 'https://vouch.test', hash: '', pathname: '' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const S = 1000, M = 60_000, H = 3600_000;
const minute = { payEvery: 'minute', window: { kind: 'relative', minutes: 1 } };
const min15 = { payEvery: 'minute', window: { kind: 'relative', minutes: 15 } };
const sec10 = { payEvery: '10s', window: { kind: 'relative', minutes: 1 } };
const status = async (p: () => unknown) => { try { await p(); return 0; } catch (e) { return (e as { status?: number }).status ?? -1; } };
const plain = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

async function draw(view: unknown) {
  (globalThis as any).__page = view;
  const { Customer } = await import('../src/web/Customer');
  return renderToStaticMarkup(createElement(Customer, { id: 'x' }));
}

describe('1. a code shown while paused', () => {
  it('asks "at your door right now?" and says that showing the code counts as yes, since the time of the tap', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    vi.setSystemTime(a.closes + 30 * S);
    f.jobs.here(a.techToken);
    const tapped = Date.now();
    vi.setSystemTime(a.closes + 3 * M);
    const page = plain(await draw(f.jobs.customerView(a.id, a.secret)));
    const { fmtClock } = await import('../src/web/api');
    expect(page).toContain('Is T at your door right now?');
    expect(page).toContain(`Showing this code now counts as 'yes, they're here' since ${fmtClock(tapped)}. If they arrived later, tap 'No, they're not here' first.`);
    expect(page).not.toContain('Show this code to T when they arrive');
  });
  it('keeps the ordinary line when the job is not paused, and the code still counts as yes', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    expect(plain(await draw(f.jobs.customerView(a.id, a.secret)))).toContain('Show this code to T when they arrive');
    vi.setSystemTime(a.closes + 30 * S);
    f.jobs.here(a.techToken);
    vi.setSystemTime(a.closes + 3 * M);
    expect(f.jobs.arrive(a.techToken, a.code())).toEqual({ result: 'late' });
  });
});

describe('2. the time to answer "I\'m here"', () => {
  for (const [name, job] of [['every minute', minute], ['every 10 seconds', sec10]] as const) {
    it(`${name}: at least 10 minutes after the window closes`, async () => {
      for (const tap of [-30 * S, 25 * S]) {
        const f = await fresh();
        const a = await acceptedJob(f, job);
        vi.setSystemTime(a.closes + tap);
        f.jobs.here(a.techToken);
        expect(f.job(a.id).answer_by).toBe(a.closes + 10 * M);
        vi.setSystemTime(a.closes + 10 * M - 1 * S);
        await f.jobs.tick();
        expect(f.job(a.id).state).toBe('paused');
        expect(f.jobs.answerHere(a.id, a.secret, 'yes').result).toBeTruthy();
      }
    });
  }
  it('the customer page says so before they accept, on both pay settings', async () => {
    for (const job of [minute, sec10]) {
      const f = await fresh();
      const { id } = await f.jobs.createJob({ techName: 'T', customerName: 'C', ...job } as any);
      const page = plain(await draw(f.jobs.customerView(id, undefined)));
      expect(page).toContain('If T taps "I\'m here", you\'ll have at least 10 minutes after the arrival window closes to answer.');
    }
  });
  it('a fixed time or a later time that would leave less than 10 minutes inside the 12 hours is refused', async () => {
    const f = await fresh();
    const make = (at: number) => f.jobs.createJob({ techName: 'T', customerName: 'C', payEvery: '10s', window: { kind: 'fixed', at } } as any);
    expect(await status(() => make(Date.now() + 12 * H - 9 * M))).toBe(400);
    const a = await make(Date.now() + 12 * H - 10 * M - 30 * S);
    f.jobs.accept(a.id);
    expect(await status(() => f.jobs.requestLate(a.techToken, 1))).toBe(400);
  });
});

describe('3. the customer cookie', () => {
  it('is SameSite=Strict, from accepting and from the private link', async () => {
    const f = await fresh();
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('guest_limits', '0')").run();
    const { app } = await import('../src/server/app.js');
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const { id } = (await (await post('/api/jobs', { techName: 'T', customerName: 'C', ...minute })).json()) as { id: string };
      const accepted = await post(`/api/c/${id}/accept`, {});
      const secret = ((await accepted.json()) as { privatePath: string }).privatePath.split('#')[1];
      const claimed = await post(`/api/c/${id}/claim`, { secret });
      for (const r of [accepted, claimed]) {
        const [cookie] = r.headers.getSetCookie();
        expect(cookie.startsWith(`vc_${id}=`)).toBe(true);
        expect(cookie).toContain('SameSite=Strict');
      }
    } finally { srv.close(); }
  });
});

describe('4. the private link', () => {
  it('is not on the page until "Switching phones?" is tapped', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    const html = await draw(f.jobs.customerView(a.id, a.secret));
    expect(html).not.toContain(a.secret);
    expect(plain(html)).toContain('Switching phones?');
  });
  it('once opened it warns about the tradesperson\'s phone and has no Copy button', async () => {
    const { PrivateLink } = await import('../src/web/Customer');
    const html = renderToStaticMarkup(createElement(PrivateLink, { link: 'https://vouch.test/c/x#s3cret', techName: 'T', startOpen: true }));
    expect(html).toContain('https://vouch.test/c/x#s3cret');
    expect(plain(html)).toContain("Never open this on the tradesperson's phone.");
    expect(html).not.toContain('<button');
  });
  it('is refused once the job is no longer active, and a wrong secret learns nothing new', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, minute);
    expect(f.jobs.claim(a.id, a.secret)).toBe(a.secret);
    f.jobs.cancel(a.id, a.secret);
    expect(await status(() => f.jobs.claim(a.id, a.secret))).toBe(410);
    await f.jobs.tick(); await f.jobs.tick();
    expect(f.job(a.id).state).toBe('done');
    expect(await status(() => f.jobs.claim(a.id, a.secret))).toBe(410);
    expect(await status(() => f.jobs.claim(a.id, 'forged'))).toBe(403);
    expect(JSON.stringify(f.jobs.customerView(a.id, a.secret))).not.toContain('privatePath');
  });
});

describe('5. the arrival code', () => {
  it('accepts the current and the previous 30 seconds, never the next', async () => {
    const f = await fresh();
    const a = await acceptedJob(f, min15);
    const t = Math.floor(Date.now() / (30 * S)) * 30 * S + 30 * S;
    vi.setSystemTime(t + 30 * S);
    const next = a.code();
    vi.setSystemTime(t - 30 * S);
    const old = a.code();
    vi.setSystemTime(t);
    expect(await status(() => f.jobs.arrive(a.techToken, next))).toBe(400);
    expect(f.jobs.arrive(a.techToken, old)).toEqual({ result: 'on_time' });
  });
});

describe('6. the answer deadline and the 12-hour limit', () => {
  async function nearLimit() {
    const f = await fresh();
    const a = await acceptedJob(f, { payEvery: 'minute', window: { kind: 'fixed', at: Date.now() + 12 * H - 10 * M } });
    return { f, a, limit: (f.job(a.id).created_at as number) + 12 * H };
  }
  it('a late tap cannot run past it', async () => {
    const { f, a, limit } = await nearLimit();
    vi.setSystemTime(a.closes + 9 * M + 50 * S);
    expect(f.jobs.here(a.techToken).answerBy).toBe(limit);
  });
  it('nor can a restart that gives the customer their lost time back', async () => {
    const { f, a, limit } = await nearLimit();
    vi.setSystemTime(a.closes + 2 * M);
    f.jobs.here(a.techToken);
    expect(f.job(a.id).answer_by).toBeLessThanOrEqual(limit);
    f.jobs.heartbeat();
    vi.setSystemTime(a.closes + 7 * M); // Vouch was down for 5 minutes
    const g = await reopen();
    g.jobs.recoverOnStart();
    expect(g.job(a.id).answer_by).toBe(limit);
  });
});

describe('people are never called "technician"', () => {
  it('not in any message the server sends', async () => {
    const f = await fresh();
    await expect(f.jobs.createJob({ customerName: 'C', ...minute } as any)).rejects.toThrow(/tradesperson/);
    const a = await acceptedJob(f, minute);
    expect(() => f.jobs.claim(a.id, 'forged')).toThrow(/tradesperson/);
    vi.setSystemTime(a.closes - 1000);
    f.jobs.arrive(a.techToken, a.code());
    expect(() => f.jobs.cancel(a.id, a.secret)).toThrow(/tradesperson/);
  });
  it('nor in any text in the pages or alerts (comments and log lines aside)', () => {
    const found: string[] = [];
    for (const dir of ['src/web', 'src/server'])
      for (const name of readdirSync(dir))
        readFileSync(`${dir}/${name}`, 'utf8').split('\n').forEach((line, i) => {
          const code = line.replace(/\/\*.*?\*\//g, '').replace(/(^|\s)(\/\/|--\s|\*\s|\/\*).*$/, '');
          if (/technician/i.test(code) && !/console\.(log|error)/.test(code)) found.push(`${dir}/${name}:${i + 1}`);
        });
    expect(found).toEqual([]);
  });
});
