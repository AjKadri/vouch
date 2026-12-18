// Slice 4: the lost-lock rule (review finding 6), guest limits, the customer's private link, withdrawing an offer,
// link previews, the WhatsApp message and alerts. The two Fiber nodes are in-memory stand-ins (test/helpers.ts).
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { acceptedJob, fresh } from './helpers';
import { shareMessage, whatsappUrl } from '../src/web/share';
import { withPreview } from '../src/server/preview';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

const input = { techName: 'Chidi', customerName: 'Mrs Okoye', payEvery: '10s', window: { kind: 'relative', minutes: 1 } } as const;
const status = async (p: () => unknown) => { try { await p(); return 0; } catch (e) { return (e as { status?: number }).status ?? -1; } };
const alerts = (f: Awaited<ReturnType<typeof fresh>>) => f.db.prepare('SELECT message FROM alerts ORDER BY id').all() as { message: string }[];
/** Let the app return a finished job's slices, as its timers would. */
async function settle(f: Awaited<ReturnType<typeof fresh>>, id: string) {
  for (let i = 0; i < 8 && f.job(id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
}
const lostRows = (f: Awaited<ReturnType<typeof fresh>>, id: string) => f.db.prepare('SELECT n FROM slices WHERE job_id = ? AND lost = 1').all(id) as { n: number }[];

describe('finding 6: an owed slice whose lock is gone', () => {
  /** Slice 1 is owed (10 s late) and its lock is gone on both nodes. */
  async function lostFirst(f: Awaited<ReturnType<typeof fresh>>, A: Awaited<ReturnType<typeof acceptedJob>>) {
    const h = f.hashOf(A.id, 1);
    f.node.invoices.set(h, 'Cancelled');
    f.node.payments.set(h, 'Failed');
    vi.setSystemTime(A.closes + 10_500);
    await f.jobs.tick();
    return h;
  }

  it('is recorded as returned and flagged lost, never paid; the technician is credited, the customer is not', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    await lostFirst(f, A);
    expect(f.slices(A.id)[0].state).toBe('returned');
    expect(lostRows(f, A.id)).toEqual([{ n: 1 }]);
    expect(f.ledger(A.id, 'customer')).toBe(0);
    expect(f.ledger(A.id, 'tech')).toBe(1);
    expect(f.node.settleCalls).toHaveLength(0);
    // it is not retried on later ticks
    for (let i = 0; i < 3; i++) await f.jobs.tick();
    expect(f.ledger(A.id, 'tech')).toBe(1);
    expect(alerts(f)).toHaveLength(1);
  });

  it('tells both people, and shows it as returned, not paid', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    await lostFirst(f, A);
    const tech = f.jobs.techView(A.techToken) as any;
    const cust = f.jobs.customerView(A.id, A.secret) as any;
    for (const v of [tech, cust]) {
      expect(v.lost).toBe(1);
      expect(v.paid).toBe(0);
      expect(v.slices[0]).toMatchObject({ n: 1, state: 'returned', lost: true });
    }
  });

  it('later slices still pay normally and the job finishes with the right totals', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    await lostFirst(f, A);
    vi.setSystemTime(A.closes + 25_000); // two slices due now; slice 2 is fine
    await f.jobs.tick();
    f.jobs.arrive(A.techToken, A.code());
    for (let i = 0; i < 6 && f.job(A.id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
    expect(f.job(A.id).state).toBe('done');
    expect(f.slices(A.id).filter((s) => s.state === 'paid').map((s) => s.n)).toEqual([2]);
    expect(f.slices(A.id).filter((s) => s.state === 'returned')).toHaveLength(9);
    expect(f.ledger(A.id, 'customer')).toBe(1);
    expect(f.ledger(A.id, 'tech')).toBe(9); // 9 slices came back, one of them the lost one
    expect(alerts(f)).toHaveLength(1);
  });

  it('also works once the job is returning (arrival already confirmed, slice owed)', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    vi.setSystemTime(A.closes + 25_000);
    const h = f.hashOf(A.id, 1);
    f.jobs.arrive(A.techToken, A.code()); // 2 slices owed
    f.node.invoices.set(h, 'Cancelled');
    f.node.payments.set(h, 'Failed');
    for (let i = 0; i < 6 && f.job(A.id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
    expect(f.job(A.id).state).toBe('done');
    expect(f.slices(A.id).map((s) => s.state).filter((s) => s === 'paid')).toHaveLength(1);
    expect(lostRows(f, A.id)).toEqual([{ n: 1 }]);
    expect(f.ledger(A.id, 'customer')).toBe(1);
    expect(f.ledger(A.id, 'tech')).toBe(9);
  });

  it('decides nothing while tech\'s payment is still moving', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const h = f.hashOf(A.id, 1);
    f.node.invoices.set(h, 'Cancelled');
    f.node.payments.set(h, 'Inflight');
    vi.setSystemTime(A.closes + 10_500);
    await f.jobs.tick();
    expect(f.slices(A.id)[0].state).toBe('held');
    expect(alerts(f)).toHaveLength(0);
    f.node.payments.set(h, 'Failed'); // now it is over
    await f.jobs.tick();
    expect(f.slices(A.id)[0].state).toBe('returned');
  });

  it('decides nothing when a node cannot be reached', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const { NodeDown } = await import('../src/server/fiber.js');
    vi.setSystemTime(A.closes + 10_500);
    f.node.hooks.invoiceStatus = () => { throw new NodeDown('down'); };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.jobs.tick();
    log.mockRestore();
    expect(f.slices(A.id)[0].state).toBe('held');
    expect(alerts(f)).toHaveLength(0);
  });

  it('is not recorded as lost if the job ended on time while the nodes were being asked', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const h = f.hashOf(A.id, 1);
    f.node.invoices.set(h, 'Cancelled');
    f.node.payments.set(h, 'Failed');
    vi.setSystemTime(A.closes + 10_500);
    const real = f.node.paymentStatus.bind(f.node);
    f.node.paymentStatus = async (x: string) => {
      const answer = await real(x);
      const back = Date.now();
      vi.setSystemTime(A.closes - 1000); // the technician's confirmed arrival, on time, lands during the call
      f.jobs.arrive(A.techToken, A.code());
      vi.setSystemTime(back);
      return answer;
    };
    await f.jobs.tick();
    expect(f.job(A.id).result).toBe('on_time');
    expect(lostRows(f, A.id)).toHaveLength(0);
    expect(alerts(f)).toHaveLength(0);
    expect(f.ledger(A.id, 'customer')).toBe(0);
  });

  it('its alert holds no link, code or secret', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    await lostFirst(f, A);
    const msg = alerts(f)[0].message;
    expect(msg).toMatch(/lock was gone/);
    const secrets = [A.id, A.techToken, A.secret, f.job(A.id).code_secret, A.code(),
      ...(f.db.prepare('SELECT hash, preimage FROM slices').all() as any[]).flatMap((r) => [r.hash, r.preimage])];
    for (const s of secrets) expect(msg).not.toContain(s);
    expect(msg).not.toMatch(/https?:|\/[tc]\//);
  });
});

describe('alerts', () => {
  it('scrub removes links, hashes, long tokens and 6-digit codes', async () => {
    const { scrub } = await import('../src/server/alerts');
    const out = scrub('see https://vouch.example/t/abcdefghijklmnopqrstuvwx code 123456 hash 0x' + 'ab'.repeat(32) + ' token ' + 'Z'.repeat(30) + ' and /c/AbCdEf123456');
    expect(out).not.toMatch(/https?:|123456|0xab|ZZZZ|\/c\//);
    expect(scrub('Vouch: tech node spendable funds are 150 CKB, below 200 CKB.')).toBe('Vouch: tech node spendable funds are 150 CKB, below 200 CKB.');
  });
  it("keeps the alert service's own message id, so a record shows the service really holds the alert", async () => {
    const f = await fresh();
    const { raiseAlert, deliverAlerts } = await import('../src/server/alerts');
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('alert_url', 'https://ntfy.example/topic-abc')").run();
    raiseAlert('Vouch test alert.');
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(JSON.stringify({ id: 'AbC123xyz', event: 'message' }))) as never);
    await deliverAlerts();
    spy.mockRestore();
    expect(f.db.prepare('SELECT delivered d, remote_id r FROM alerts').get()).toMatchObject({ d: 1, r: 'AbC123xyz' });
  });
  it('is delivered to the configured address once, and a failure never logs the address', async () => {
    const f = await fresh();
    const { raiseAlert, deliverAlerts } = await import('../src/server/alerts');
    f.settings; // module loaded
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('alert_url', 'https://ntfy.example/very-secret-topic')").run();
    raiseAlert('Vouch test alert.');
    const calls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (u: string) => { calls.push(u); throw new Error(`connect failed to ${u}`); }) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await deliverAlerts();
    expect(calls).toEqual(['https://ntfy.example/very-secret-topic']);
    expect(err.mock.calls.flat().join(' ')).not.toContain('very-secret-topic');
    expect((f.db.prepare('SELECT delivered d FROM alerts').get() as any).d).toBe(0); // retried later
    fetchSpy.mockImplementation((async () => new Response('ok')) as never);
    await deliverAlerts();
    await deliverAlerts();
    expect((f.db.prepare('SELECT delivered d FROM alerts').get() as any).d).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2); // one failed, one delivered, none repeated
    fetchSpy.mockRestore(); err.mockRestore();
  });
});

describe('guest limits', () => {
  const o = (visitor: string, ip = 'ip-a') => ({ visitor, ipHash: ip });
  it('one active bond per visitor, with a clear message; frees up when the offer is taken back', async () => {
    const f = await fresh();
    const a = await f.jobs.createJob({ ...input }, o('v1'));
    const e = await f.jobs.createJob({ ...input }, o('v1')).catch((x) => x);
    expect(e.status).toBe(429);
    expect(e.message).toMatch(/already have a bond locked/);
    f.jobs.withdraw(a.techToken);
    // until the slices are back the bond still counts as locked
    expect((await f.jobs.createJob({ ...input }, o('v1')).catch((x) => x)).status).toBe(429);
    await settle(f, a.id);
    expect((await f.jobs.createJob({ ...input }, o('v1'))).id).toBeTruthy();
  });
  it('twenty jobs a day per visitor, and the refusal says exactly when the next one is allowed', async () => {
    const f = await fresh();
    const first = Date.now();
    for (let i = 0; i < 20; i++) {
      const j = await f.jobs.createJob({ ...input }, o('v2', `ip-${i}`)); // different addresses, so only the visitor limit can fire
      f.jobs.withdraw(j.techToken);
      await settle(f, j.id);
    }
    vi.setSystemTime(first + 20 * 3600_000 + 30 * 60_000); // the first job turns 24 hours old in 3 h 30 min
    const e = await f.jobs.createJob({ ...input }, o('v2', 'ip-9')).catch((x) => x);
    expect(e.status).toBe(429);
    expect(e.message).toBe("You've reached the limit of 20 jobs in 24 hours. You can create another in 3 hours 30 minutes.");
    expect(e.retryAfter).toBe(3.5 * 3600);
    vi.setSystemTime(first + 24 * 3600_000 - 1000);
    expect((await f.jobs.createJob({ ...input }, o('v2', 'ip-9')).catch((x) => x)).status).toBe(429); // a second early: still no
    vi.setSystemTime(first + 24 * 3600_000 + 1000);
    expect((await f.jobs.createJob({ ...input }, o('v2', 'ip-9'))).id).toBeTruthy();
  });
  it('eight active bonds per network address (mobile networks share one), however many visitor ids; another address is unaffected', async () => {
    const f = await fresh();
    for (let i = 0; i < 8; i++) await f.jobs.createJob({ ...input }, o(`vv${i}`, 'office'));
    const e = await f.jobs.createJob({ ...input }, o('vv-new', 'office')).catch((x) => x);
    expect(e.status).toBe(429);
    expect(e.message).toMatch(/Your network already has 8 bonds locked.*within 16 minutes/);
    // Another address is not held back by the limit. (The stand-in has one channel, and eight bonds fill it, so it is "full", not 429.)
    const other = await f.jobs.createJob({ ...input }, o('vv-new', 'elsewhere')).catch((x) => x);
    expect(other.status).toBe(503);
    expect(other.message).toMatch(/full right now/);
  });
  it('a hundred jobs a day per network address', async () => {
    const f = await fresh();
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('visitor_daily_max', '99'), ('ip_active_max', '99')").run();
    for (let i = 0; i < 100; i++) {
      const j = await f.jobs.createJob({ ...input }, o(`d${i}`, 'busy'));
      f.jobs.withdraw(j.techToken);
      await settle(f, j.id);
    }
    const e = await f.jobs.createJob({ ...input }, o('d-last', 'busy')).catch((x) => x);
    expect(e.status).toBe(429);
    expect(e.message).toMatch(/your network has reached the limit of 100 jobs in 24 hours\. You can create another in 2[34] hours/);
  });
  it('a visitor with a bond locked is told what to do and by when, for each state the job can be in', async () => {
    const f = await fresh();
    const a = await f.jobs.createJob({ ...input }, o('v3'));
    const again = async () => (await f.jobs.createJob({ ...input }, o('v3')).catch((x) => x)) as { status: number; message: string; retryAfter?: number };
    let e = await again(); // offered: the offer ends by itself in 15 minutes
    expect(e.message).toMatch(/Take that offer back.*in a few seconds.*comes back by itself in 16 minutes/);
    expect(e.retryAfter).toBeUndefined(); // not certain, so no exact time is promised
    f.jobs.accept(a.id); // 1-minute window, a slice every 10 s: over in at most 160 s
    e = await again();
    expect(e.message).toMatch(/job in progress.*if nothing changes, that is within 3 minutes/);
    f.jobs.here(a.techToken); // paused: the customer has until 10 minutes after the 1-minute window closes
    e = await again();
    expect(e.message).toMatch(/within 12 minutes/);
  });
  it('two creations at the same instant by one visitor: exactly one wins', async () => {
    const f = await fresh();
    const r = await Promise.allSettled([f.jobs.createJob({ ...input }, o('race')), f.jobs.createJob({ ...input }, o('race'))]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(f.node.invoices.size).toBe(10); // only the winner locked anything
  });
  it('can be switched off by the operator, and is off for callers with no origin (the checks)', async () => {
    const f = await fresh();
    await f.jobs.createJob({ ...input });
    await f.jobs.createJob({ ...input });
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('guest_limits', '0')").run();
    await f.jobs.createJob({ ...input }, o('v3'));
    await f.jobs.createJob({ ...input }, o('v3'));
  });
  it('a full app says so plainly', async () => {
    const f = await fresh();
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('guest_limits', '0')").run();
    for (let i = 0; i < 8; i++) await f.jobs.createJob({ ...input });
    const e = await f.jobs.createJob({ ...input }).catch((x) => x);
    expect(e.status).toBe(503);
    expect(e.message).toMatch(/full right now/);
  });
});

describe('the visitor\'s real address behind Caddy', () => {
  it('ipKey: v4 as is, v4-mapped unwrapped, v6 grouped by /64, junk is "unknown"', async () => {
    const { ipKey } = await import('../src/server/limits');
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(ipKey('2001:db8:1:2::1'));
    expect(ipKey('2001:db8:1:3::1')).not.toBe(ipKey('2001:db8:1:2::1'));
    expect(ipKey('2a01:4f9:c014:a45::1')).toBe('2a01:4f9:c014:a45::/64');
    expect(ipKey('nonsense')).toBe('unknown');
  });
  it('the stored value is a keyed hash that does not contain the address', async () => {
    const f = await fresh();
    const { ipHash } = await import('../src/server/limits');
    const h = ipHash('203.0.113.7');
    expect(h).toMatch(/^[0-9a-f]{24}$/);
    expect(h).toBe(ipHash('203.0.113.7'));
    expect(h).not.toBe(ipHash('203.0.113.8'));
    f.settings;
  });
  it('behind a proxy on this machine, the visitor is the address the proxy saw; a spoofed X-Forwarded-For does not help', async () => {
    const seen: string[] = [];
    const app = express();
    app.set('trust proxy', 'loopback'); // exactly what index.ts sets
    app.get('/', (req, res) => { seen.push(req.ip ?? ''); res.end(); });
    const srv = createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const get = (h: Record<string, string>) => fetch(`http://127.0.0.1:${port}/`, { headers: h });
    await get({});                                                   // someone on the server itself
    await get({ 'x-forwarded-for': '198.51.100.9' });                // what Caddy sends: the visitor
    await get({ 'x-forwarded-for': '203.0.113.99, 198.51.100.9' });  // a visitor who pre-seeds the header: Caddy appends the real one
    srv.close();
    expect(seen.map((s) => s.replace('::ffff:', ''))).toEqual(['127.0.0.1', '198.51.100.9', '198.51.100.9']);
  });
  it('the per-address request limit counts each address on its own', async () => {
    const f = await fresh();
    const { requestLimit } = await import('../src/server/limits');
    f.db.prepare("INSERT INTO settings (key, value) VALUES ('ip_requests_per_minute', '5')").run();
    const run = (ip: string) => { let code = 200; requestLimit({ ip } as any, { setHeader() {}, status(c: number) { code = c; return this; }, json() {} } as any, () => {}); return code; };
    const a = Array.from({ length: 7 }, () => run('198.51.100.1'));
    expect(a.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(a.slice(5)).toEqual([429, 429]);
    expect(run('198.51.100.2')).toBe(200);
    // the time given is the time it really opens, however often someone asked while it was shut
    let said = '';
    const ask = () => { let code = 200; requestLimit({ ip: '198.51.100.1' } as any, { setHeader(_k: string, v: string) { said = v; }, status(c: number) { code = c; return this; }, json() {} } as any, () => {}); return code; };
    vi.setSystemTime(Date.now() + 40_000);
    expect([ask(), said]).toEqual([429, '20']);
    vi.setSystemTime(Date.now() + 19_000);
    expect(ask()).toBe(429);
    vi.setSystemTime(Date.now() + 1_000);
    expect(ask()).toBe(200);
  });
});

describe('the customer\'s private link', () => {
  it('is in the accepting browser\'s view only, never in the technician\'s or anyone else\'s', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const mine = f.jobs.customerView(A.id, A.secret) as any;
    expect(mine.privatePath).toBe(`/c/${A.id}#${A.secret}`);
    const everyoneElse = [
      JSON.stringify(f.jobs.techView(A.techToken)),
      JSON.stringify(f.jobs.customerView(A.id, undefined)),
      JSON.stringify(f.jobs.customerView(A.id, 'a-forged-secret')),
    ];
    for (const body of everyoneElse) {
      expect(body).not.toContain(A.secret);
      expect(body).not.toContain('privatePath');
    }
    // not in the offer the customer saw before accepting either
    const B = await f.jobs.createJob({ ...input, customerName: 'Other' } as any);
    expect(JSON.stringify(f.jobs.customerView(B.id, undefined))).not.toContain('privatePath');
  });
  it('brings the job back on another phone; a wrong secret is refused and changes nothing', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    expect(f.jobs.claim(A.id, A.secret)).toBe(A.secret);
    const again = f.jobs.customerView(A.id, f.jobs.claim(A.id, A.secret)) as any;
    expect(again.viewer).toBe('customer');
    expect(again.code.value).toBe(A.code());
    expect(await status(() => f.jobs.claim(A.id, 'nope'))).toBe(403);
    expect(await status(() => f.jobs.claim(A.id, undefined))).toBe(403);
    expect(await status(() => f.jobs.claim('missing', A.secret))).toBe(403);
    expect(f.job(A.id).state).toBe('accepted');
  });
  it('an unaccepted job can\'t be claimed', async () => {
    const f = await fresh();
    const { id } = await f.jobs.createJob({ ...input } as any);
    expect(await status(() => f.jobs.claim(id, ''))).toBe(403);
  });
});

describe('taking an offer back', () => {
  it('returns the whole bond and pays nothing', async () => {
    const f = await fresh();
    const { id, techToken } = await f.jobs.createJob({ ...input } as any);
    f.jobs.withdraw(techToken);
    for (let i = 0; i < 6 && f.job(id).state !== 'done'; i++) { vi.setSystemTime(Date.now() + 6000); await f.jobs.tick(); }
    expect(f.job(id).state).toBe('done');
    expect(f.job(id).result).toBe('declined');
    expect(f.ledger(id, 'customer')).toBe(0);
    expect(f.ledger(id, 'tech')).toBe(10);
    expect(f.slices(id).every((s) => s.state === 'returned')).toBe(true);
  });
  it('is refused once the customer has accepted; the job is untouched', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    expect(await status(() => f.jobs.withdraw(A.techToken))).toBe(409);
    expect(f.job(A.id).state).toBe('accepted');
    vi.setSystemTime(A.closes + 5000);
    await f.jobs.tick();
    expect(await status(() => f.jobs.withdraw(A.techToken))).toBe(409);
    expect(f.job(A.id).state).toBe('late');
  });
  it('and a customer can no longer accept it', async () => {
    const f = await fresh();
    const { id, techToken } = await f.jobs.createJob({ ...input } as any);
    f.jobs.withdraw(techToken);
    expect(await status(() => f.jobs.accept(id))).toBe(409);
  });
  it('accept and withdraw at once: exactly one wins', async () => {
    const f = await fresh();
    const { id, techToken } = await f.jobs.createJob({ ...input } as any);
    const r = [await status(() => f.jobs.accept(id)), await status(() => f.jobs.withdraw(techToken))];
    expect(r.filter((x) => x === 0)).toHaveLength(1);
  });
});

describe('link previews and the WhatsApp message', () => {
  it('previews carry generic tags, escape the address, and read nothing from the job', async () => {
    const html = '<html><head><title>Vouch</title></head><body></body></html>';
    const out = withPreview(html, 'https://vouch.example/c/abc"><script>x</script>');
    expect(out).toContain('property="og:title"');
    expect(out).toContain('noindex');
    expect(out).not.toContain('<script>');
    expect(out.match(/<title>/g)).toHaveLength(1);
  });
  it('fetching the customer page changes nothing', async () => {
    const f = await fresh();
    const { id } = await f.jobs.createJob({ ...input } as any);
    const before = JSON.stringify(f.job(id));
    for (let i = 0; i < 3; i++) f.jobs.customerView(id, undefined); // what a preview fetch reads
    expect(JSON.stringify(f.job(id))).toBe(before);
    expect(f.job(id).state).toBe('offered');
  });
  it('the WhatsApp message names the customer and holds only the customer link, with no phone number', async () => {
    const f = await fresh();
    const A = await acceptedJob(f, { ...input });
    const view = f.jobs.techView(A.techToken) as any;
    const link = `https://vouch.example${view.customerPath}`;
    const text = shareMessage(view, link);
    expect(text).toContain('Mrs Okoye');
    expect(text).toContain('Chidi');
    expect(text).toContain(link);
    for (const secret of [A.techToken, A.secret, f.job(A.id).code_secret, A.code()]) expect(text).not.toContain(secret);
    expect(text.match(/https?:\/\/\S+/g)).toEqual([link]);
    const url = whatsappUrl(text);
    expect(url.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(url.slice('https://wa.me/?text='.length))).toBe(text);
    expect(url).not.toMatch(/wa\.me\/\d/);
  });
});

describe('Slice 4 fix: sharing on WhatsApp', () => {
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17 Safari/605.1.15';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17 Mobile/15E148 Safari/604.1';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
  const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
  it('a phone uses its own share menu if it has one, else the WhatsApp link; a computer opens WhatsApp Web', async () => {
    const { shareMode, isPhone } = await import('../src/web/share');
    const share = () => {};
    expect(shareMode({ userAgent: IPHONE, maxTouchPoints: 5, share })).toBe('phone-menu');
    expect(shareMode({ userAgent: ANDROID, maxTouchPoints: 5, share })).toBe('phone-menu');
    expect(shareMode({ userAgent: ANDROID, maxTouchPoints: 5 })).toBe('phone-link');
    expect(shareMode({ userAgent: MAC, maxTouchPoints: 0, share })).toBe('web'); // Safari on a Mac has share(), but this is a computer
    expect(shareMode({ userAgent: WIN, maxTouchPoints: 0, share })).toBe('web');
    expect(shareMode({ userAgent: WIN, maxTouchPoints: 10, share })).toBe('web'); // a touch laptop is still a computer
    expect(isPhone({ userAgent: MAC, maxTouchPoints: 5 })).toBe(true); // an iPad that asks for the desktop site
  });
  it('the web link goes straight to WhatsApp Web with the whole message encoded, and holds only the customer link', async () => {
    const { whatsappWebUrl, whatsappUrl, shareMessage } = await import('../src/web/share');
    const msg = shareMessage({ customerName: 'Mrs Okoye', techName: "Chidi O'Neil", windowKind: 'relative', windowMinutes: 1, closesAt: null, payEveryLabel: 'every 10 seconds' }, 'https://vouch.example/c/AbC');
    const u = new URL(whatsappWebUrl(msg));
    expect([u.origin, u.pathname]).toEqual(['https://web.whatsapp.com', '/send/']);
    expect(u.searchParams.get('text')).toBe(msg);
    expect(new URL(whatsappUrl(msg)).searchParams.get('text')).toBe(msg);
    expect(msg).toContain('https://vouch.example/c/AbC');
  });
});
