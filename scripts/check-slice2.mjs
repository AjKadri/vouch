// Slice 2 check. Drives the hosted app and compares what it says with what the two Fiber nodes say.
// Reaches the server through an SSH tunnel (the app and node RPC ports are localhost-only on the server).
import { spawn } from 'node:child_process';
import { db as appDb, limitsOff, limitsBack } from './lib.mjs';

const HOST = process.env.VOUCH_HOST ?? 'myvps';
const P = { app: 28400, tech: 28227, cust: 28327 };
const tunnel = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `${P.app}:127.0.0.1:18400`, '-L', `${P.tech}:127.0.0.1:18227`, '-L', `${P.cust}:127.0.0.1:18327`, HOST], { stdio: 'inherit' });
process.on('exit', () => tunnel.kill());

const t0 = Date.now();
const log = (...a) => console.log(`[+${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function expect(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function rpc(port, method, params = {}) {
  const r = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [params] }) });
  const b = await r.json();
  if (b.error) throw new Error(`${method}: ${JSON.stringify(b.error)}`);
  return b.result;
}
// A tiny browser: its own cookie jar.
class Browser {
  jar = {};
  async call(path, body) {
    const res = await fetch(`http://127.0.0.1:${P.app}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', connection: 'close', cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const text = await res.text();
    this.last = text;
    return { status: res.status, json: JSON.parse(text) };
  }
}
const seen = []; // every API response body, to prove no secret leaves the server
const api = async (b, path, body) => { const r = await b.call(path, body); seen.push(b.last); return r; };

async function nodes() {
  const out = {};
  for (const n of ['tech', 'cust']) {
    const cs = (await rpc(P[n], 'list_channels')).channels.sort((a, b) => a.channel_outpoint.localeCompare(b.channel_outpoint));
    out[n] = cs.map((c) => ({ local: Number(BigInt(c.local_balance) / 100_000_000n), offered: Number(BigInt(c.offered_tlc_balance) / 100_000_000n), received: Number(BigInt(c.received_tlc_balance) / 100_000_000n), tlcs: c.pending_tlcs.filter((t) => !Object.values(t.status).includes('RemoveAckConfirmed')).length }));
  }
  return out;
}
const total = (s, n, f) => s[n].reduce((a, c) => a + c[f], 0);

async function createJob(b, over = {}) {
  const r = await api(b, '/api/jobs', { techName: 'Check Tech', customerName: 'Check Customer', payEvery: 'minute', window: { kind: 'relative', minutes: 1 }, ...over });
  if (r.status !== 201) throw new Error(`create failed ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}
async function waitFor(fn, what, ms = 120_000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(500); }
}
async function arriveWithCode(tech, cust, id, token) {
  const c = (await api(cust, `/api/c/${id}`)).json;
  return api(tech, `/api/t/${token}/arrive`, { code: c.code.value });
}

// One full job: create, accept, wait until `lateSec` after the window closes, arrive.
async function lateJob(label, payEvery, lateSec) {
  const tech = new Browser(), cust = new Browser();
  const { id, techToken } = await createJob(tech, { payEvery });
  const offer = (await api(cust, `/api/c/${id}`)).json;
  expect(`${label}: customer page before accepting says "pays ${payEvery === 'minute' ? 'every minute' : 'every 10 seconds'}"`, offer.payEveryLabel === (payEvery === 'minute' ? 'every minute' : 'every 10 seconds') && offer.state === 'offered');
  const acc = await api(cust, `/api/c/${id}/accept`, {});
  const closes = acc.json.closesAt;
  log(`${label}: accepted, window closes ${new Date(closes).toISOString().slice(11, 19)}Z, will arrive ${lateSec}s late`);
  await sleep(Math.max(0, closes + lateSec * 1000 - Date.now()));
  const r = await arriveWithCode(tech, cust, id, techToken);
  log(`${label}: arrival -> ${JSON.stringify(r.json)}`);
  const final = await waitFor(async () => { const v = (await api(tech, `/api/t/${techToken}`)).json; return v.state === 'done' ? v : null; }, `${label} done`);
  return { label, id, techToken, final, hashes: final.slices.map((s) => s.hash), tech, cust };
}

async function nodeTruth(job) {
  const inv = [], pay = [];
  for (const h of job.hashes) {
    inv.push((await rpc(P.cust, 'get_invoice', { payment_hash: h })).status);
    pay.push((await rpc(P.tech, 'get_payment', { payment_hash: h })).status);
  }
  const c = (a, k) => a.filter((x) => x === k).length;
  return { paidInv: c(inv, 'Paid'), cancelledInv: c(inv, 'Cancelled'), success: c(pay, 'Success'), failed: c(pay, 'Failed') };
}

(async () => {
  await sleep(2500); // tunnel
  console.log(`\nSlice 2 check, ${new Date().toISOString()}\n`);
  const health = await (await fetch(`http://127.0.0.1:${P.app}/api/health`, { headers: { connection: 'close' } })).json();
  log('app health', JSON.stringify(health));
  const before = await nodes();
  log(`nodes before: tech local ${total(before, 'tech', 'local')} CKB, locked out ${total(before, 'tech', 'offered')}, live TLCs ${before.tech.reduce((a, c) => a + c.tlcs, 0)}; cust local ${total(before, 'cust', 'local')} CKB, locked in ${total(before, 'cust', 'received')}, live TLCs ${before.cust.reduce((a, c) => a + c.tlcs, 0)}`);
  // This check only touches jobs it creates, and changes nothing if anything else is held or unfinished.
  const others = appDb("SELECT id FROM jobs WHERE state != 'done'");
  if (total(before, 'tech', 'offered') !== 0 || total(before, 'cust', 'received') !== 0 || others.length) {
    console.error(`REFUSING TO RUN: something is already held or unfinished (${others.length} unfinished jobs). Nothing was changed.`);
    process.exit(3);
  }
  expect('start: nothing is locked on either node', true);
  limitsOff(); // this run makes several jobs from one address; put back at the end

  // Fixed time that can't finish within 12 hours
  console.log('\n-- Fixed time that cannot finish within 12 hours');
  {
    const b = new Browser();
    const r = await api(b, '/api/jobs', { techName: 'x', customerName: 'y', payEvery: 'minute', window: { kind: 'fixed', at: Date.now() + 13 * 3600_000 } });
    log(`status ${r.status}: ${r.json.error}`);
    const after = await nodes();
    expect('rejected with a clear message', r.status === 400 && /12 hours/.test(r.json.error));
    expect('nothing locked on either node', total(after, 'tech', 'offered') === 0 && after.tech.every((c) => c.tlcs === 0));
  }

  // Hold-invoice inspection + customer page before accepting + tech-browser rules, on one offered job
  console.log('\n-- Inspect a hold invoice, and open the customer link in the technician\'s browser');
  const tech = new Browser(), cust = new Browser();
  const { id, techToken } = await createJob(tech, { payEvery: '10s', window: { kind: 'relative', minutes: 15 } });
  const offer = (await api(cust, `/api/c/${id}`)).json;
  const h0 = offer.slices[0].hash;
  const inv = await rpc(P.cust, 'get_invoice', { payment_hash: h0 });
  const attr = inv.invoice.data.attrs.find((a) => 'final_htlc_minimum_expiry_delta' in a);
  log(`hold invoice ${h0.slice(0, 14)}…: status ${inv.status}, final_htlc_minimum_expiry_delta ${attr?.final_htlc_minimum_expiry_delta} = ${Number(BigInt(attr.final_htlc_minimum_expiry_delta)) / 3_600_000} h`);
  expect('final_expiry_delta is 72 hours (0xf731400)', attr?.final_htlc_minimum_expiry_delta === '0xf731400' && Number(BigInt(attr.final_htlc_minimum_expiry_delta)) === 72 * 3600_000);
  const tl = (await rpc(P.tech, 'list_channels')).channels.flatMap((c) => c.pending_tlcs).filter((t) => !Object.values(t.status).includes('RemoveAckConfirmed')).filter((t) => offer.slices.some((s) => s.hash === t.payment_hash));
  const minH = Math.min(...tl.map((t) => (Number(BigInt(t.expiry)) - Date.now()) / 3.6e6));
  log(`${tl.length} of 10 TLCs seen on tech, shortest expiry ${minH.toFixed(2)} h away`);
  expect('all 10 slices are held on the nodes, each lock at least 72 h', tl.length === 10 && minH >= 72);
  const invs = await Promise.all(offer.slices.map((s) => rpc(P.cust, 'get_invoice', { payment_hash: s.hash })));
  expect('cust shows 10 invoices Received', invs.every((i) => i.status === 'Received'));
  expect('customer page before accepting says "pays every 10 seconds"', offer.payEveryLabel === 'every 10 seconds' && offer.state === 'offered' && offer.viewer === 'visitor');
  expect('no preimage and no code in the offer', !('code' in offer) && !/preimage/i.test(JSON.stringify(offer)));

  const early = await api(tech, `/api/t/${techToken}/arrive`, { code: '000000' });
  expect('technician cannot arrive before the customer accepts', early.status === 409, early.json.error);
  await api(cust, `/api/c/${id}/accept`, {});
  const custView = (await api(cust, `/api/c/${id}`)).json;
  expect('accepting browser sees a 6-digit code', /^\d{6}$/.test(custView.code?.value ?? ''), custView.code?.value ? 'code shown' : '');
  const asTech = await api(tech, `/api/c/${id}`);
  log(`technician's browser opens the customer link: ${JSON.stringify(asTech.json)}`);
  expect('tech browser sees "already accepted", no code in the response', asTech.json.state === 'accepted_elsewhere' && !('code' in asTech.json) && !/\d{6}/.test(asTech.json.state));
  const techView = (await api(tech, `/api/t/${techToken}`)).json;
  expect('technician page carries no code either', !('code' in techView) && !JSON.stringify(techView).includes(custView.code.value));
  const wrong = await api(tech, `/api/t/${techToken}/arrive`, { code: custView.code.value === '123456' ? '654321' : '123456' });
  expect('a wrong code is refused', wrong.status === 400, wrong.json.error);
  const notMe = await api(tech, `/api/c/${id}/decline`, {});
  log(`"This wasn't me" from the technician's browser: ${notMe.status} ${JSON.stringify(notMe.json)}`);
  const stillOn = (await api(tech, `/api/t/${techToken}`)).json;
  expect('"This wasn\'t me" from a browser that didn\'t accept is refused and changes nothing', notMe.status === 403 && stillOn.state === 'accepted' && stillOn.slices.every((s) => s.state === 'held'));
  const fin = await arriveWithCode(tech, cust, id, techToken);
  const nm = await waitFor(async () => { const v = (await api(tech, `/api/t/${techToken}`)).json; return v.state === 'done' ? v : null; }, 'on-time job done');
  expect('the customer\'s code then ends it on time: 0 paid, 10 returned', fin.status === 200 && nm.result === 'on_time' && nm.paid === 0 && nm.returned === 10);

  // The three money cases, run at once
  console.log('\n-- Three real jobs at once: 3:30 late (every minute), 0:35 late (every 10 s), and on time');
  const onTime = (async () => {
    const t = new Browser(), c = new Browser();
    const { id, techToken } = await createJob(t, { window: { kind: 'relative', minutes: 15 } });
    await api(c, `/api/c/${id}/accept`, {});
    const r = await arriveWithCode(t, c, id, techToken);
    log(`on time: arrival -> ${JSON.stringify(r.json)}`);
    const final = await waitFor(async () => { const v = (await api(t, `/api/t/${techToken}`)).json; return v.state === 'done' ? v : null; }, 'on time done');
    return { label: 'on time', id, techToken, final, hashes: final.slices.map((s) => s.hash) };
  })();
  const [a, b, c] = await Promise.all([lateJob('every minute, 3:30 late', 'minute', 210), lateJob('every 10 s, 0:35 late', '10s', 35), onTime]);
  console.log('');
  const expectPaid = { [a.label]: 3, [b.label]: 3, [c.label]: 0 };
  for (const j of [a, b, c]) {
    const want = expectPaid[j.label];
    const states = j.final.slices.map((s) => s.state);
    const truth = await nodeTruth(j);
    log(`${j.label}: result ${j.final.result}; slices ${states.filter((s) => s === 'paid').length} paid, ${states.filter((s) => s === 'returned').length} returned; ledger ${JSON.stringify(j.final.record)}; nodes: ${truth.paidInv} invoices Paid / ${truth.cancelledInv} Cancelled, ${truth.success} payments Success / ${truth.failed} Failed`);
    expect(`${j.label}: ${want} slices Paid, ${10 - want} returned (app)`, states.filter((s) => s === 'paid').length === want && states.filter((s) => s === 'returned').length === 10 - want);
    expect(`${j.label}: the nodes agree (invoices and payments)`, truth.paidInv === want && truth.success === want && truth.cancelledInv === 10 - want && truth.failed === 10 - want);
    expect(`${j.label}: ledger agrees (customer +${want}, technician net ${10 - want})`, (j.final.record.customer ?? 0) === want && j.final.record.tech === 10 - want);
  }
  expect('results are late, late, on_time', a.final.result === 'late' && b.final.result === 'late' && c.final.result === 'on_time');

  // Node balances
  await sleep(3000);
  const after = await nodes();
  const paid = 6;
  console.log('');
  log(`nodes after: tech local ${total(after, 'tech', 'local')} (was ${total(before, 'tech', 'local')}), cust local ${total(after, 'cust', 'local')} (was ${total(before, 'cust', 'local')}); locked: tech ${total(after, 'tech', 'offered')}, cust ${total(after, 'cust', 'received')}; live TLCs ${after.tech.reduce((x, y) => x + y.tlcs, 0)}/${after.cust.reduce((x, y) => x + y.tlcs, 0)}`);
  expect(`node balances: tech -${paid} CKB, cust +${paid} CKB`, total(after, 'tech', 'local') === total(before, 'tech', 'local') - paid && total(after, 'cust', 'local') === total(before, 'cust', 'local') + paid);
  expect('nothing left locked on either node', total(after, 'tech', 'offered') === 0 && total(after, 'cust', 'received') === 0 && after.tech.every((x) => x.tlcs === 0) && after.cust.every((x) => x.tlcs === 0));
  expect('no preimage ever appeared in an API response', !seen.some((s) => /preimage/i.test(s)));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  limitsBack();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('CHECK ABORTED:', e); try { limitsBack(); } catch {} process.exit(2); });
