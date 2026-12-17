// Keeps the `tech` node funded and tells the owner when it can't.
// Late payments move CKB from tech to cust. When a channel's spendable tech balance falls low, cust sends some back
// with an ordinary payment. Refills are recorded apart from jobs and never touch a user's balance or a receipt.
import { db, tx } from './db.js';
import * as fiber from './fiber.js';
import * as settings from './settings.js';

const now = () => Date.now();
type Refill = { id: number; channel: string; amount: number; hash: string; preimage: string; state: string; created_at: number };

/** Fault injection for the Slice 3 check: die at an exact point, once. Set in the settings table; cleared before dying. */
export function crashAt(point: string) {
  if (settings.str('crash_point') !== point) return;
  settings.unset('crash_point');
  console.error(`crash_point ${point}: killing the app`);
  process.kill(process.pid, 'SIGKILL');
}

export function fundsLow(): boolean {
  return settings.meta('alert_active') === '1';
}

async function advance(r: Refill) {
  if (await fiber.refillInvoicePaid(r.hash)) return finish(r, 'done');
  const st = await fiber.refillPaymentStatus(r.hash);
  if (st === 'Success') return finish(r, 'done');
  if (st === 'Failed') return finish(r, 'failed', 'payment failed');
  if (st === 'Inflight' || st === 'Created') {
    if (r.state === 'planned') db.prepare("UPDATE refills SET state = 'sent', updated_at = ? WHERE id = ?").run(now(), r.id);
    return;
  }
  // No payment exists for this refill yet: send it. A second send of the same invoice is impossible, so a crash here is safe.
  if (now() - r.created_at > 10 * 60_000) return finish(r, 'failed', 'never sent; too old');
  const invoice = await fiber.refillInvoice(r.preimage, r.hash, r.amount);
  await fiber.sendRefill(invoice, r.channel, r.amount);
  crashAt('refill_after_send');
  db.prepare("UPDATE refills SET state = 'sent', updated_at = ? WHERE id = ?").run(now(), r.id);
}
function finish(r: Refill, state: 'done' | 'failed', error?: string) {
  db.prepare('UPDATE refills SET state = ?, error = ?, updated_at = ? WHERE id = ?').run(state, error ?? null, now(), r.id);
  console.log(`refill ${r.id}: ${state} (${r.amount} CKB)${error ? ` ${error}` : ''}`);
}

async function topUp() {
  const open = db.prepare("SELECT * FROM refills WHERE state IN ('planned','sent') ORDER BY id").all() as Refill[];
  for (const r of open) {
    try { await advance(r); } catch (e) { console.error(`refill ${r.id}: ${(e as Error).message}`); }
  }
  if (db.prepare("SELECT 1 FROM refills WHERE state IN ('planned','sent')").get()) return; // one at a time
  const lastFail = db.prepare("SELECT MAX(updated_at) t FROM refills WHERE state = 'failed'").get() as { t: number | null };
  if (lastFail.t && now() - lastFail.t < 30_000) return;

  const below = settings.num('refill_below');
  const channels = (await fiber.listChannels()).filter((c) => c.ready && c.techSpendable < below).sort((a, b) => a.techSpendable - b.techSpendable);
  if (!channels.length) return;
  const spare = await fiber.custSpendable();
  for (const c of channels) {
    const amount = Math.min(settings.num('refill_amount'), spare.get(c.outpoint) ?? 0);
    if (amount < 1) continue;
    const s = fiber.makeSecret();
    const id = Number(db.prepare("INSERT INTO refills (channel, amount, hash, preimage, state, created_at, updated_at) VALUES (?,?,?,?, 'planned', ?, ?)")
      .run(c.outpoint, amount, s.hash, s.preimage, now(), now()).lastInsertRowid);
    console.log(`refill ${id}: planned ${amount} CKB over ${c.outpoint.slice(0, 14)} (tech spendable ${c.techSpendable}, below ${below})`);
    crashAt('refill_after_plan');
    await advance(db.prepare('SELECT * FROM refills WHERE id = ?').get(id) as Refill);
    return;
  }
}

async function checkAlert() {
  if (db.prepare("SELECT 1 FROM refills WHERE state IN ('planned','sent')").get()) return;
  const total = (await fiber.listChannels()).filter((c) => c.ready).reduce((a, c) => a + c.techSpendable, 0);
  const below = settings.num('alert_below');
  const active = settings.meta('alert_active') === '1';
  if (total < below && !active) {
    const message = `Vouch: tech node spendable funds are ${total} CKB, below ${below} CKB, and cust could not refill them. New jobs are paused. Send testnet CKB to the tech node.`;
    tx(() => {
      db.prepare('INSERT INTO alerts (at, message) VALUES (?, ?)').run(now(), message);
      settings.setMeta('alert_active', '1');
    });
    console.error(`ALERT: ${message}`);
  } else if (total >= below && active) {
    settings.setMeta('alert_active', '0');
    console.log(`alert cleared: tech spendable ${total} CKB`);
  }
  await deliverAlerts();
}

async function deliverAlerts() {
  const url = settings.str('alert_url') ?? process.env.ALERT_URL;
  if (!url) return;
  for (const a of db.prepare('SELECT id, message FROM alerts WHERE delivered = 0 ORDER BY id').all() as { id: number; message: string }[]) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain', Title: 'Vouch alert', Priority: 'high' }, body: a.message, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      db.prepare('UPDATE alerts SET delivered = 1 WHERE id = ?').run(a.id);
      console.log(`alert ${a.id}: delivered`);
    } catch (e) {
      console.error(`alert ${a.id}: delivery failed: ${(e as Error).message}`);
    }
  }
}

let busy = false;
export async function maintain() {
  if (busy) return;
  busy = true;
  try {
    await topUp();
    await checkAlert();
  } catch (e) {
    console.error(`funds: ${(e as Error).message}`);
  } finally {
    busy = false;
  }
}
