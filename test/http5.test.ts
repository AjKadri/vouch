// Slice 5 over real HTTP and real cookies: a request sent straight to the server (not through the page) from a browser that
// didn't accept is refused, and the arrival-code slowdown tells the technician when to try again.
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fresh } from './helpers';

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

class Browser {
  jar: Record<string, string> = {};
  constructor(private base: string) {}
  async call(path: string, body?: unknown) {
    const res = await fetch(`${this.base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any, headers: res.headers };
  }
}

async function server() {
  const f = await fresh();
  f.db.prepare("INSERT INTO settings (key, value) VALUES ('guest_limits', '0')").run();
  const { app } = await import('../src/server/app.js');
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { f, base, close: () => srv.close() };
}
const input = { techName: 'T', customerName: 'C', payEvery: 'minute', window: { kind: 'relative', minutes: 1 } };

describe('over HTTP', () => {
  it('only the browser that accepted can cancel, answer "I\'m here" or answer a new time; everyone else gets 403 and nothing changes', async () => {
    const { f, base, close } = await server();
    try {
      const tech = new Browser(base), cust = new Browser(base), stranger = new Browser(base), forged = new Browser(base);
      const made = (await tech.call('/api/jobs', input)).json as { id: string; techToken: string };
      expect((await cust.call(`/api/c/${made.id}/accept`, {})).status).toBe(200);
      forged.jar[`vc_${made.id}`] = 'not-the-secret';
      const closes = f.job(made.id).closes_at as number;
      vi.setSystemTime(closes + 30_000);
      expect((await tech.call(`/api/t/${made.techToken}/here`, {})).status).toBe(200); // paused
      const before = JSON.stringify([f.job(made.id), f.slices(made.id)]);
      for (const b of [tech, stranger, forged]) {
        for (const [path, body] of [['cancel', {}], ['decline', {}], ['confirm', { answer: 'yes' }], ['confirm', { answer: 'not_here' }], ['late', { accept: true }]] as const) {
          const r = await b.call(`/api/c/${made.id}/${path}`, body);
          expect([path, r.status]).toEqual([path, 403]);
          expect(r.json.error).toMatch(/already accepted on another device/);
        }
      }
      expect(JSON.stringify([f.job(made.id), f.slices(made.id)])).toBe(before);
      // the technician's page and the customer cookie are different things: the technician has no way to the customer's routes
      const seen = (await stranger.call(`/api/c/${made.id}`)).json;
      expect(seen.state).toBe('accepted_elsewhere');
      expect(JSON.stringify(seen)).not.toMatch(/code|cancelNow|privatePath/);
      // the accepting browser can
      const c = await cust.call(`/api/c/${made.id}`);
      expect(c.json.cancelNow).toEqual({ stayPaid: 0, returned: 10 });
      expect((await cust.call(`/api/c/${made.id}/cancel`, {})).json).toEqual({ result: 'cancelled' });
      expect((await cust.call(`/api/c/${made.id}/cancel`, {})).json).toEqual({ result: 'cancelled' }); // double tap
      expect(f.job(made.id).result).toBe('cancelled');
    } finally { close(); }
  });

  it('the technician asks for more time over HTTP; a bad request is a 400 and a second one a 409', async () => {
    const { f, base, close } = await server();
    try {
      const tech = new Browser(base), cust = new Browser(base);
      const made = (await tech.call('/api/jobs', { ...input, window: { kind: 'relative', minutes: 15 } })).json;
      await cust.call(`/api/c/${made.id}/accept`, {});
      expect((await tech.call(`/api/t/${made.techToken}/late`, { minutes: 90 })).status).toBe(400);
      expect((await tech.call(`/api/t/${made.techToken}/late`, { minutes: 10 })).status).toBe(200);
      expect((await tech.call(`/api/t/${made.techToken}/late`, { minutes: 10 })).status).toBe(409);
      const v = (await cust.call(`/api/c/${made.id}`)).json;
      expect(v.lateRequest).toMatchObject({ status: 'pending', moveMs: 600_000 });
      expect((await cust.call(`/api/c/${made.id}/late`, { accept: true })).status).toBe(200);
      expect(f.job(made.id).late_status).toBe('accepted');
    } finally { close(); }
  });

  it('slow guessing answers 429 with Retry-After and says how long to wait', async () => {
    const { f, base, close } = await server();
    try {
      const tech = new Browser(base), cust = new Browser(base);
      const made = (await tech.call('/api/jobs', { ...input, window: { kind: 'relative', minutes: 15 } })).json;
      await cust.call(`/api/c/${made.id}/accept`, {});
      const t0 = Date.now();
      for (let i = 0; i < 21; i++) {
        vi.setSystemTime(t0 + i * 10_000);
        const r = await tech.call(`/api/t/${made.techToken}/arrive`, { code: '000000' });
        expect(r.status).toBe(i === 20 ? 400 : 400);
      }
      vi.setSystemTime(t0 + 20 * 10_000 + 12_000);
      const r = await tech.call(`/api/t/${made.techToken}/arrive`, { code: '000000' });
      expect(r.status).toBe(429);
      expect(r.headers.get('retry-after')).toBe('48');
      expect(r.json).toMatchObject({ retryAfterSeconds: 48 });
      expect(r.json.error).toMatch(/48 seconds/);
      expect(f.job(made.id).code_fails).toBe(21);
    } finally { close(); }
  });
});
