import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Hook = (hash: string, n?: number) => Promise<void> | void;

/** The two Fiber nodes, in memory. Tests hold a call at an exact point with the hooks, and move the clock by hand. */
export class FakeNode {
  invoices = new Map<string, string>();
  payments = new Map<string, string>();
  settleCalls: string[] = [];
  cancelCalls: string[] = [];
  locked = 0;
  hooks: { lockSlice?: Hook; invoiceStatus?: Hook; settle?: Hook } = {};
  async lockSlice(hash: string) {
    await this.hooks.lockSlice?.(hash, ++this.locked);
    this.invoices.set(hash, 'Received');
    this.payments.set(hash, 'Inflight');
  }
  async invoiceStatus(hash: string) {
    await this.hooks.invoiceStatus?.(hash);
    return this.invoices.get(hash) ?? 'NotFound';
  }
  async paymentStatus(hash: string) { return this.payments.get(hash) ?? 'NotFound'; }
  async settle(hash: string) {
    this.settleCalls.push(hash);
    await this.hooks.settle?.(hash);
    this.invoices.set(hash, 'Paid');
    this.payments.set(hash, 'Success');
  }
  async cancel(hash: string) {
    this.cancelCalls.push(hash);
    this.invoices.set(hash, 'Cancelled');
    this.payments.set(hash, 'Failed');
  }
}

export function gate() {
  let release!: () => void, reached!: () => void;
  return {
    wait: new Promise<void>((r) => (release = r)),
    arrived: new Promise<void>((r) => (reached = r)),
    release: () => release(),
    reach: () => reached(),
  };
}

async function bind() {
  const jobs = await import('../src/server/jobs.js');
  const { db } = await import('../src/server/db.js');
  const settings = await import('../src/server/settings.js');
  const node = (globalThis as any).__fakeNode as FakeNode;
  const hashOf = (jobId: string, n: number) => (db.prepare('SELECT hash FROM slices WHERE job_id = ? AND n = ?').get(jobId, n) as { hash: string }).hash;
  const job = (id: string) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
  const slices = (id: string) => db.prepare('SELECT n, state FROM slices WHERE job_id = ? ORDER BY n').all(id) as { n: number; state: string }[];
  const ledger = (id: string, party: string) => (db.prepare('SELECT COALESCE(SUM(delta),0) t FROM ledger WHERE job_id = ? AND party = ?').get(id, party) as { t: number }).t;
  return { jobs, db, settings, node, hashOf, job, slices, ledger };
}

/** A fresh database file and a fresh copy of the app's modules, so no test sees another's state. */
export async function fresh() {
  const { vi } = await import('vitest');
  vi.resetModules();
  process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'vouch-test-')), 'test.db');
  (globalThis as any).__fakeNode = new FakeNode();
  return bind();
}

/** The app restarted: new copies of its modules on the same database file and the same two nodes. In-memory state is gone. */
export async function reopen() {
  const { vi } = await import('vitest');
  vi.resetModules();
  return bind();
}

/** Create a job and have a customer accept it. Returns what a test needs to act as both people. */
export async function acceptedJob(f: Awaited<ReturnType<typeof fresh>>, over: Record<string, unknown> = {}) {
  const { id, techToken } = await f.jobs.createJob({ techName: 'T', customerName: 'C', payEvery: '10s', window: { kind: 'relative', minutes: 1 }, ...over } as any);
  const secret = f.jobs.accept(id);
  const closes = f.job(id).closes_at as number;
  const code = () => (f.jobs.customerView(id, secret) as any).code.value as string;
  return { id, techToken, secret, closes, code };
}
