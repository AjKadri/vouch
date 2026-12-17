// Slice 3 check. Drives the hosted app and compares it with what the two Fiber nodes say.
// Kills and stops only Vouch's own services (vouch-app, vouch-tech, vouch-cust) and edits only Vouch's own database.
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { startTunnel, sleep, ssh, db, setSetting, restoreSettings, limitsOff, limitsBack, rpcOn, readNode, Browser, cleanupStuck } from './lib.mjs';

const P = { app: 29400, tech: 29227, cust: 29327 };
const ALERT_SERVER_PORT = 19999, ALERT_SERVER_VIA = 18997;
startTunnel(P, ['-R', `${ALERT_SERVER_VIA}:127.0.0.1:${ALERT_SERVER_PORT}`]);
const tech = rpcOn(P.tech), cust = rpcOn(P.cust);
// Every job this run creates carries this name, so cleanup and the watchdog can tell its jobs from anyone else's.
const TAG = `Check ${randomBytes(4).toString('hex')}`;
const BASE = `http://127.0.0.1:${P.app}`;

// Clock arithmetic copied from src/server/clock.ts, so the check does not trust the code it checks.
const EVERY = { minute: 60_000, '10s': 10_000 };
const due = (elapsed, every) => (elapsed <= 0 ? 0 : Math.min(10, Math.floor(elapsed / every)));

const t0 = Date.now();
const log = (...a) => console.log(`[+${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const results = [];
/** End this run's own unfinished jobs and put back only the settings it changed. Never touches anyone else's. */
function abort(code) {
  try { cleanupStuck(TAG); restoreSettings(); limitsBack(); console.error('this run\'s unfinished jobs were ended and its settings restored'); } catch (e) { console.error('cleanup failed:', e.message); }
  process.exit(code);
}
process.on('SIGINT', () => abort(130));
function expect(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const seen = []; // every API response, to prove no secret leaves the server
const api = async (b, path, body) => { const r = await b.call(path, body); seen.push(r.text); return r; };

async function waitFor(fn, what, ms = 180_000, step = 400) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(step); }
}
async function appUp() { return waitFor(async () => { try { return (await fetch(`${BASE}/api/health`, { headers: { connection: 'close' } })).ok; } catch { return false; } }, 'app up', 60_000, 300); }
const status = async () => (await fetch(`${BASE}/api/status`, { headers: { connection: 'close' } })).json();
const unit = (u) => Object.fromEntries(ssh(`systemctl show -p NRestarts,ActiveState,MainPID ${u}`).trim().split('\n').map((l) => l.split('=')));
async function nodesReady() {
  return waitFor(async () => { try { const [a, b] = [await readNode(tech), await readNode(cust)]; return a.ready && b.ready; } catch { return false; } }, 'both nodes ready', 150_000, 1000);
}

// ── jobs ──
class Job {
  constructor(over = {}) { this.tech = new Browser(BASE); this.cust = new Browser(BASE); this.over = over; }
  async create() {
    const r = await api(this.tech, '/api/jobs', { techName: TAG, customerName: 'Check Customer', payEvery: 'minute', window: { kind: 'relative', minutes: 1 }, ...this.over });
    if (r.status !== 201) throw new Error(`create failed ${r.status} ${r.text}`);
    this.id = r.json.id; this.token = r.json.techToken;
    this.offer = (await api(this.cust, `/api/c/${this.id}`)).json;
    this.hashes = this.offer.slices.map((s) => s.hash);
    return this;
  }
  /** A limit for this one offer only. The default for everyone else is left alone. */
  async setOfferLimit(ms) { db('UPDATE jobs SET offer_ttl_ms = ? WHERE id = ? AND tech_name = ?', [ms, this.id, TAG]); this.offer = await this.custView(); }
  async accept(b = this.cust) { return api(b, `/api/c/${this.id}/accept`, {}); }
  async acceptOk() { const r = await this.accept(); if (r.status !== 200) throw new Error(`accept failed ${r.status} ${r.text}`); this.closes = r.json.closesAt; this.skew = r.json.serverNow - Date.now(); return this; }
  view = async () => (await api(this.tech, `/api/t/${this.token}`)).json;
  custView = async () => (await api(this.cust, `/api/c/${this.id}`)).json;
  async arrive(token = this.token, b = this.tech) {
    const c = (await this.custView()).code?.value ?? '000000';
    return api(b, `/api/t/${token}/arrive`, { code: c });
  }
  async done(ms = 240_000) { return waitFor(async () => { const v = await this.view(); return v.state === 'done' ? v : null; }, `job ${this.id} done`, ms); }
  serverNow() { return Date.now() + this.skew; }
  async sleepUntil(serverTs) { await sleep(Math.max(0, serverTs - this.serverNow())); }
}

async function truth(hashes) {
  const inv = [], pay = [];
  for (const h of hashes) {
    inv.push((await cust('get_invoice', { payment_hash: h })).status);
    pay.push((await tech('get_payment', { payment_hash: h })).status);
  }
  const c = (a, k) => a.filter((x) => x === k).length;
  return { paid: c(inv, 'Paid'), cancelled: c(inv, 'Cancelled'), held: c(inv, 'Received'), success: c(pay, 'Success'), failed: c(pay, 'Failed') };
}
/** Every rule that must hold when a job is done: app, ledger and both nodes agree, nothing paid or returned twice. */
async function verifyDone(label, job, v, want) {
  const states = v.slices.map((s) => s.state);
  const paid = states.filter((s) => s === 'paid').length, returned = states.filter((s) => s === 'returned').length;
  const n = await truth(job.hashes);
  const entries = db("SELECT party, reason, COUNT(*) AS c FROM ledger WHERE job_id = ? GROUP BY party, reason", [job.id]);
  const dup = entries.filter((e) => e.c > 1 && /slice/.test(e.reason));
  const ledger = Object.fromEntries(db('SELECT party, SUM(delta) AS t FROM ledger WHERE job_id = ? GROUP BY party', [job.id]).map((r) => [r.party, r.t]));
  log(`${label}: result ${v.result}, ${paid} paid, ${returned} returned; payCount ${v.payCount}; nodes: ${n.paid} invoices Paid / ${n.cancelled} Cancelled, ${n.success} payments Success / ${n.failed} Failed; ledger customer +${ledger.customer ?? 0}, tech net ${ledger.tech ?? 0}`);
  expect(`${label}: paid + returned = 10, and paid = the count the job decided on`, paid + returned === 10 && paid === v.payCount, `paid ${paid}, returned ${returned}, payCount ${v.payCount}`);
  expect(`${label}: both nodes agree with the app`, n.paid === paid && n.success === paid && n.cancelled === returned && n.failed === returned && n.held === 0);
  expect(`${label}: no slice was credited or returned twice in the ledger`, dup.length === 0 && (ledger.customer ?? 0) === paid && ledger.tech === 10 - paid);
  if (want !== undefined) expect(`${label}: expected ${want} paid`, paid === want, `paid ${paid}`);
  return { paid, returned };
}

// ── phase helpers ──
async function crashTour() {}
void crashTour;

(async () => {
  await sleep(2500);
  console.log(`\nSlice 3 check, ${new Date().toISOString()}\n`);
  await appUp();
  const R = (await readNode(tech)), Rc = (await readNode(cust));
  const sum = (n, f) => n.channels.reduce((a, c) => a + c[f], 0);
  const total0 = sum(R, 'local') + sum(Rc, 'local');
  log(`start: tech local ${sum(R, 'local')} CKB, cust local ${sum(Rc, 'local')} CKB (together ${total0}); live locks tech ${R.tlcs} / cust ${Rc.tlcs}`);
  // This check may only ever touch jobs it created. If anything else is unfinished, stop before changing anything.
  const foreign = db("SELECT id, state FROM jobs WHERE state != 'done'");
  if (R.tlcs !== 0 || Rc.tlcs !== 0 || foreign.length || (await status()).heldSlices !== 0) {
    console.error(`REFUSING TO RUN: something is already held or unfinished (${R.tlcs} locks on tech, ${Rc.tlcs} on cust, ${foreign.length} unfinished jobs). This check only touches jobs it creates, so it will not start. Nothing was changed.`);
    process.exit(3);
  }
  expect('start: nothing is locked on either node, and the app holds nothing', true);
  limitsOff(); // this run makes many jobs from one address; put back at the end (and by abort)
  // While it runs, a job that is not this run's means someone else is using the app: stop at once, touching nothing of theirs.
  let strangers = 0;
  setInterval(() => {
    try {
      const other = db("SELECT id FROM jobs WHERE state != 'done' AND tech_name != ?", [TAG]);
      strangers = other.length ? strangers + 1 : 0;
      if (strangers >= 2) { console.error(`ABORTING: another user's job appeared (${other[0].id}). Ending only this run's own jobs.`); abort(4); }
    } catch {}
  }, 15_000).unref();

  if (!process.env.ONLY_FUNDS) { // ONLY_FUNDS=1 skips to the funds phase while developing
  // ═════════ 1. Technician's name is required ═════════
  console.log('\n== Technician name is required');
  {
    const b = new Browser(BASE);
    const body = { customerName: 'Mrs Okoye', payEvery: 'minute', window: { kind: 'relative', minutes: 1 } };
    const a = await api(b, '/api/jobs', body);
    const w = await api(b, '/api/jobs', { ...body, techName: '   ' });
    const c = await api(b, '/api/jobs', { ...body, techName: '<>' });
    log(`no name: ${a.status} ${a.json.error}`);
    expect('creating a job with no technician name is refused with a clear message', a.status === 400 && /name/i.test(a.json.error));
    expect('a blank or tag-only name is refused too', w.status === 400 && c.status === 400);
    expect('nothing was locked by the refused requests', (await status()).heldSlices === 0);
  }

  // ═════════ 2. An offer nobody accepts is returned, and frees its space ═════════
  console.log('\n== An offer nobody accepts returns by itself (limit of 30 s on this one offer)');
  {
    const before = await status();
    const j = await new Job().create();
    await j.setOfferLimit(30_000);
    const mid = await status();
    const cu = await readNode(cust);
    log(`offer made: held slices ${before.heldSlices} -> ${mid.heldSlices}; cust holds ${cu.tlcs} locks; offer expires at ${new Date(j.offer.offerExpiresAt).toISOString().slice(11, 19)}Z`);
    expect('the unaccepted offer holds 10 slices and says when it expires', mid.heldSlices === before.heldSlices + 10 && j.offer.offerExpiresAt > Date.now());
    await sleep(Math.max(0, j.offer.offerExpiresAt - (Date.now() + (j.offer.serverNow - Date.now()))) + 1000);
    const v = await j.done(60_000);
    const after = await status();
    const cu2 = await readNode(cust), te2 = await readNode(tech);
    log(`after the limit: result ${v.result}; held slices ${after.heldSlices}; locks tech ${te2.tlcs} / cust ${cu2.tlcs}`);
    expect('after the limit the job is `expired` and finished', v.state === 'done' && v.result === 'expired');
    await verifyDone('expired offer', j, v, 0);
    expect('its space is free again: held slices back to where they were, no locks on either node', after.heldSlices === before.heldSlices && te2.tlcs === 0 && cu2.tlcs === 0);
    const late = await j.accept();
    expect('accepting the expired offer is refused', late.status === 409 || late.status === 410, `${late.status} ${late.json.error}`);
  }

  // ═════════ parallel group ═════════
  console.log('\n== Group A, all at once: 12-hour limit, full no-show, fixed-window offer, races, wrong codes');

  // 12 hours: pay what is due, return everything else
  const twelveHours = (async () => {
    const j = await new Job({ payEvery: 'minute', window: { kind: 'relative', minutes: 1 } }).create();
    await j.acceptOk();
    await j.sleepUntil(j.closes + 70_000);
    await waitFor(async () => (await j.view()).slices[0].state === 'paid', '12h: first slice paid', 30_000);
    log('12-hour job: slice 1 paid; now moving its start 13 hours into the past');
    db('UPDATE jobs SET created_at = created_at - ? WHERE id = ?', [13 * 3600_000, j.id]);
    const v = await j.done(60_000);
    expect('12-hour job: ended `expired`, 1 paid and 9 returned', v.result === 'expired' && v.paid === 1 && v.returned === 9);
    await verifyDone('12-hour job', j, v, 1);
  })();

  // full no-show at 10 s: all 10 paid, then the job closes
  const noShow = (async () => {
    const j = await new Job({ payEvery: '10s', window: { kind: 'relative', minutes: 1 } }).create();
    await j.acceptOk();
    const v = await j.done(300_000);
    log(`no-show job closed ${Math.round((Date.now() + j.skew - j.closes) / 1000)} s after its window`);
    expect('no-show: job closes as `no_show` with all 10 paid', v.result === 'no_show' && v.paid === 10 && v.returned === 0);
    await verifyDone('no-show', j, v, 10);
    const late = await j.arrive();
    expect('no-show: arriving afterwards is refused, the job is finished', late.status === 409, late.json.error);
    const cv = await j.custView();
    expect('no-show: the customer sees the job as finished with a no-show result', cv.state === 'done' && cv.result === 'no_show');
  })();

  // fixed-window offer: returns when its time comes, with the normal 15-minute limit still in place
  const fixed = (async () => {
    const j = await new Job({ payEvery: 'minute', window: { kind: 'fixed', at: Date.now() + 75_000 } }).create();
    log(`fixed-window offer: expires at ${new Date(j.offer.offerExpiresAt).toISOString().slice(11, 19)}Z (its arrival time), not 15 minutes later`);
    expect('fixed-window offer expires at its arrival time, not after 15 minutes', j.offer.offerExpiresAt <= Date.now() + 80_000);
    const v = await j.done(150_000);
    expect('fixed-window offer: `expired`, all 10 returned', v.result === 'expired' && v.returned === 10);
    await verifyDone('fixed-window offer', j, v, 0);
  })();

  // races
  const races = (async () => {
    // a) double tap on Accept, from five devices at the same instant
    const j = await new Job({ payEvery: 'minute', window: { kind: 'relative', minutes: 15 } }).create();
    const devices = Array.from({ length: 5 }, () => new Browser(BASE));
    const rs = await Promise.all(devices.map((d) => j.accept(d)));
    const ok = rs.filter((r) => r.status === 200).length;
    log(`double tap on accept x5: statuses ${rs.map((r) => r.status).join(', ')}`);
    expect('race: five simultaneous accepts, exactly one wins; the rest are told it is already accepted', ok === 1 && rs.filter((r) => r.status === 409).length === 4);
    j.cust = devices[rs.findIndex((r) => r.status === 200)];
    j.closes = rs.find((r) => r.status === 200).json.closesAt;
    const r1 = await j.arrive();
    const v1 = await j.done(60_000);
    expect('race: the winner arrives on time, 0 paid, 10 returned', r1.status === 200 && v1.result === 'on_time' && v1.paid === 0);
    await verifyDone('accept race', j, v1, 0);

    // b) arrival, a second tap on arrival, and "this wasn't me", all at the moment a slice falls due
    const offsets = [-120, 0, 120]; // ms around the boundary where slice 2 is due
    await Promise.all(offsets.map(async (off, i) => {
      const k = await new Job({ payEvery: '10s', window: { kind: 'relative', minutes: 1 } }).create();
      await k.acceptOk();
      const other = new Browser(BASE); // a device that did not accept
      const boundary = k.closes + 20_000 + off;
      const code = async () => (await k.custView()).code.value;
      await k.sleepUntil(boundary - 400);
      const c = await code();
      await k.sleepUntil(boundary);
      const fire = await Promise.all([
        api(k.tech, `/api/t/${k.token}/arrive`, { code: c }),
        api(new Browser(BASE), `/api/t/${k.token}/arrive`, { code: c }),
        api(other, `/api/c/${k.id}/decline`, {}),
      ]);
      const codes = fire.map((r) => r.status);
      const v = await k.done(90_000);
      log(`arrival race ${i + 1} (${off >= 0 ? '+' : ''}${off} ms around the due time): arrive ${codes[0]}, arrive again ${codes[1]}, "not me" ${codes[2]} -> ${v.result}, ${v.paid} paid`);
      const wins = (codes[0] === 200 ? 1 : 0) + (codes[1] === 200 ? 1 : 0) + (codes[2] === 200 ? 1 : 0);
      expect(`race ${i + 1}: three requests at once produce exactly one final result, and the other device's "this wasn't me" is refused (403 while the job is open, 409 once the arrival has finished it)`, wins === 1 && v.result === 'late' && (codes[2] === 403 || codes[2] === 409), `statuses ${codes.join('/')}`);
      await verifyDone(`race ${i + 1}`, k, v);
    }));
  })();

  // wrong codes on one job never lock out another
  const codes = (async () => {
    const mk = async () => { const j = await new Job({ payEvery: 'minute', window: { kind: 'relative', minutes: 15 } }).create(); await j.acceptOk(); return j; };
    const [A, B, C, D] = await Promise.all([mk(), mk(), mk(), mk()]);
    const wrongFor = async (j) => { const c = (await j.custView()).code.value; return c === '123456' ? '654321' : '123456'; };
    const w = await wrongFor(A);
    const seenStatus = [];
    for (let i = 0; i < 9; i++) seenStatus.push((await api(A.tech, `/api/t/${A.token}/arrive`, { code: w })).status);
    log(`job A, 9 wrong codes: ${seenStatus.join(' ')}`);
    expect('wrong codes: job A is locked out after 8 wrong codes', seenStatus.slice(0, 8).every((s) => s === 400) && seenStatus[8] === 429);
    const aGood = await A.arrive();
    expect('wrong codes: while locked out, even the right code on job A is refused', aGood.status === 429);
    const bWrong = await api(B.tech, `/api/t/${B.token}/arrive`, { code: await wrongFor(B) });
    const bGood = await B.arrive();
    expect('wrong codes: job B is not affected: a wrong code gets the normal 400, and the right code works at once', bWrong.status === 400 && bGood.status === 200, `${bWrong.status}, ${bGood.status}`);
    const cross = await api(D.tech, `/api/t/${D.token}/arrive`, { code: (await A.custView()).code.value });
    expect("wrong codes: job A's right code does not work on job D", cross.status === 400);
    const dGood = await D.arrive();
    expect('wrong codes: job D still arrives normally', dGood.status === 200);
    log('waiting 62 s for job A\'s lockout to end');
    await sleep(62_000);
    const aAfter = await A.arrive();
    expect('wrong codes: job A can arrive once its minute is over', aAfter.status === 200, `${aAfter.status}`);
    const cGood = await C.arrive();
    expect('wrong codes: job C arrives normally too', cGood.status === 200);
    for (const [n, j] of [['A', A], ['B', B], ['C', C], ['D', D]]) await verifyDone(`wrong-codes job ${n}`, j, await j.done(60_000), 0);
  })();


  // an accepted job can't be cancelled or changed by any browser that didn't accept it (REVIEW.md finding 1)
  const protectedJob = (async () => {
    const j = await new Job({ payEvery: '10s', window: { kind: 'relative', minutes: 1 } }).create();
    await j.acceptOk();
    const attempts = async () => {
      const other = new Browser(BASE), forged = new Browser(BASE);
      forged.jar[`vc_${j.id}`] = 'not-the-secret';
      return [(await api(other, `/api/c/${j.id}/decline`, {})).status, (await api(j.tech, `/api/c/${j.id}/decline`, {})).status, (await api(forged, `/api/c/${j.id}/decline`, {})).status, (await api(j.cust, `/api/c/${j.id}/decline`, {})).status];
    };
    const snap = async () => { const v = await j.view(); return JSON.stringify({ state: v.state, result: v.result, closesAt: v.closesAt, slices: v.slices.map((s) => s.state === 'paid' ? 'paid' : s.state === 'paying' ? 'paying' : s.state) }); };
    const before = await snap();
    const early = await attempts();
    const otherView = (await api(new Browser(BASE), `/api/c/${j.id}`)).json;
    log(`accepted job, cancel attempts from a stranger, the technician, a forged cookie and the accepting browser: ${early.join(', ')}`);
    expect('accepted job: a cancel from any browser that didn\'t accept is refused (403), and the accepting browser is told it isn\'t available yet (409)', early.join() === '403,403,403,409');
    expect('accepted job: the job, clock and slices are unchanged by those requests', (await snap()) === before);
    expect('accepted job: another browser sees "accepted elsewhere" and no code', otherView.state === 'accepted_elsewhere' && !('code' in otherView));
    await j.sleepUntil(j.closes + 25_000);
    const late = await attempts();
    const v = await j.view();
    expect('accepted job, late: the same requests are still refused and nothing is returned', late.join() === '403,403,403,409' && v.state === 'late' && v.result === null && v.closesAt === j.closes && v.slices.every((s) => s.state !== 'returned'));
    const r = await j.arrive();
    expect('accepted job: the real arrival still works afterwards', r.status === 200);
    await verifyDone('protected job', j, await j.done(120_000));
  })();

  await Promise.all([twelveHours, noShow, fixed, races, codes, protectedJob]);

  // ═════════ 3. Vouch itself goes down ═════════
  console.log('\n== Vouch is force-killed and kept down for 2 minutes while technicians are late (offer limit 100 s, so one offer runs out while Vouch is down)');
  {
    const X = await new Job().create(); // never accepted
    await X.setOfferLimit(100_000); // must still come back, though the app is down when its time runs out
    const S = await new Job({ payEvery: '10s', window: { kind: 'relative', minutes: 1 } }).create();
    await S.acceptOk();
    await sleep(4000);
    const M = await new Job({ payEvery: 'minute', window: { kind: 'relative', minutes: 1 } }).create();
    await M.acceptOk();
    const killAt = S.closes + 4000; // S is 4 s late, M a little over 0 s late: nothing due yet
    await S.sleepUntil(killAt);
    const before = await S.view();
    const pid = unit('vouch-app').MainPID;
    ssh(`kill -9 ${pid}; systemctl stop vouch-app`);
    const downAt = Date.now();
    log(`app force-killed (pid ${pid}) at ${new Date().toISOString().slice(11, 19)}Z and held down`);
    let alive = false; try { await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) }); alive = true; } catch {}
    expect('the app is really down', !alive);
    await sleep(120_000 - (Date.now() - downAt));
    ssh('systemctl start vouch-app');
    await appUp();
    log(`app back after ${Math.round((Date.now() - downAt) / 1000)} s`);
    for (const [label, j, every] of [['every 10 s', S, EVERY['10s']], ['every minute', M, EVERY.minute]]) {
      const v = await j.view();
      const effLate = v.serverNow - v.closesAt;
      const wallLate = v.serverNow - (v.closesAt - v.downtimeMs);
      log(`${label}: app counts it ${Math.round(effLate / 1000)} s late (wall clock says ${Math.round(wallLate / 1000)} s); downtime recorded ${Math.round(v.downtimeMs / 1000)} s; ${v.paid} paid`);
      expect(`${label}: the 2 minutes of downtime are recorded and not counted as lateness`, v.downtimeMs > 105_000 && v.downtimeMs < 135_000 && effLate < 25_000 && wallLate > 110_000);
      j.every = every;
    }
    // X: its time ran out while the app was down; it must be returned now
    const xv = await X.done(60_000);
    expect('an offer whose time ran out while Vouch was down is `expired` and returned after the restart', xv.result === 'expired');
    await verifyDone('offer that expired during downtime', X, xv, 0);
    // Arrive at a known effective lateness
    const arriveAt = async (j, effMs) => { const v = await j.view(); j.skew = v.serverNow - Date.now(); await j.sleepUntil(v.closesAt + effMs); return j.arrive(); };
    const [rs, rm] = await Promise.all([arriveAt(S, 25_000), arriveAt(M, 65_000)]);
    expect('both technicians then arrive with the right code', rs.status === 200 && rm.status === 200, `${rs.status}, ${rm.status}`);
    for (const [label, j] of [['every 10 s', S], ['every minute', M]]) {
      const v = await j.done(120_000);
      const expected = due(v.arrivedAt - v.closesAt, j.every);
      const naive = due(v.arrivedAt - (v.closesAt - v.downtimeMs), j.every);
      log(`${label}: arrived ${Math.round((v.arrivedAt - v.closesAt) / 1000)} s late by Vouch's clock; paid ${v.paid}; a clock that ignored the downtime would have paid ${naive}`);
      expect(`${label}: paid exactly what the clock says without the downtime (${expected}), not ${naive}`, v.paid === expected && naive > v.paid);
      await verifyDone(`downtime ${label}`, j, v, expected);
    }
    // the app restarted by hand above; also prove the heartbeat gap only counts when late
    expect('the restart left no job half-finished', (await status()).heldSlices === 0);
  }

  // ═════════ 4. A slice falls due while `tech` is down ═════════
  console.log('\n== `tech` is stopped while slices fall due, then started');
  {
    const j = await new Job({ payEvery: '10s', window: { kind: 'relative', minutes: 1 } }).create();
    await j.acceptOk();
    await j.sleepUntil(j.closes - 5000);
    ssh('systemctl stop vouch-tech');
    log('tech node stopped 5 s before the window closes');
    await j.sleepUntil(j.closes + 35_000);
    const mid = await j.view();
    const invs = await Promise.all(j.hashes.slice(0, 3).map(async (h) => (await cust('get_invoice', { payment_hash: h })).status));
    log(`tech down, 35 s late: slices 1-3 show ${mid.slices.slice(0, 3).map((s) => s.state).join(', ')}; invoices on cust: ${invs.join(', ')}`);
    expect('while tech is down, no slice is shown as paid unless its invoice is Paid', mid.slices.every((s, i) => s.state !== 'paid' || invs[i] === 'Paid'));
    const sending = mid.slices.slice(0, 3).filter((s) => s.state === 'paying').length;
    ssh('systemctl start vouch-tech');
    log('tech node started');
    let violations = 0, sawSendingThenPaid = sending > 0;
    await waitFor(async () => {
      const v = await j.view();
      for (const s of v.slices) if (s.state === 'paid') {
        const st = (await cust('get_invoice', { payment_hash: s.hash })).status;
        if (st !== 'Paid') violations++;
      }
      return v.slices.slice(0, 3).every((s) => s.state === 'paid');
    }, 'slices 1-3 paid after tech restart', 120_000, 500);
    expect('slices that fell due while tech was down end up paid, and none was shown as paid before its invoice was Paid', violations === 0, `${sending} of slices 1-3 were showing "sending" when tech came back; violations ${violations}`);
    void sawSendingThenPaid;
    await nodesReady();
    await j.sleepUntil(j.closes + 75_000);
    const r = await j.arrive();
    const v = await j.done(120_000);
    expect('later slices pay normally after the restart; the job finishes', r.status === 200 && v.state === 'done');
    await verifyDone('tech stopped', j, v);
  }

  // ═════════ 5. kill -9 each node and the app while slices are held ═════════
  console.log('\n== kill -9 of `tech`, then `cust`, then the app, with 10 slices held');
  {
    const j = await new Job({ payEvery: '10s', window: { kind: 'fixed', at: Date.now() + 240_000 } }).create();
    await j.acceptOk();
    const heldNow = async () => ({ t: await readNode(tech), c: await readNode(cust) });
    const sameHeld = async () => {
      const { t, c } = await heldNow();
      const inv = await Promise.all(j.hashes.map(async (h) => (await cust('get_invoice', { payment_hash: h })).status));
      const pay = await Promise.all(j.hashes.map(async (h) => (await tech('get_payment', { payment_hash: h })).status));
      return j.hashes.every((h) => t.hashes.has(h) && c.hashes.has(h)) && inv.every((s) => s === 'Received') && pay.every((s) => s === 'Inflight' || s === 'Created') && t.tlcs === 10 && c.tlcs === 10;
    };
    expect('before any kill: all 10 slices held on both nodes', await sameHeld());
    for (const u of ['vouch-tech', 'vouch-cust']) {
      const before = unit(u);
      const pid = before.MainPID;
      ssh(`kill -9 ${pid}`);
      const killedAt = Date.now();
      log(`${u}: kill -9 on pid ${pid}`);
      await waitFor(() => { const x = unit(u); return Number(x.NRestarts) > Number(before.NRestarts) && x.ActiveState === 'active' && x.MainPID !== pid; }, `${u} restarted by itself`, 120_000, 1000);
      const after = unit(u);
      log(`${u}: back by itself after ${Math.round((Date.now() - killedAt) / 1000)} s (restarts ${before.NRestarts} -> ${after.NRestarts}, new pid ${after.MainPID}); nobody started it`);
      await nodesReady();
      const ok = await waitFor(async () => { try { return await sameHeld(); } catch { return false; } }, `${u}: slices still held`, 60_000, 1000);
      expect(`${u}: restarted on its own and all 10 slices are still held (invoices Received, payments Inflight, none lost)`, ok === true);
    }
    const before = unit('vouch-app');
    ssh(`kill -9 ${before.MainPID}`);
    await waitFor(() => { const x = unit('vouch-app'); return Number(x.NRestarts) > Number(before.NRestarts) && x.ActiveState === 'active'; }, 'app restarted by itself', 60_000, 500);
    await appUp();
    expect('app: force-killed, restarted on its own, still holds all 10 slices', (await sameHeld()) === true && (await j.view()).state === 'accepted');
    await j.sleepUntil(j.closes + 35_000);
    const r = await j.arrive();
    const v = await j.done(120_000);
    expect('after all three kills, late slices pay and the rest return normally', r.status === 200 && v.result === 'late' && v.paid === due(v.arrivedAt - v.closesAt, EVERY['10s']), `${v.paid} paid`);
    await verifyDone('after the kills', j, v);
  }


  // ═════════ 5b. Slow locking, on the real nodes (REVIEW.md finding 2) ═════════
  console.log('\n== Slow locking: a bond that takes over 2 minutes to lock, then fails, then is cut short by a kill');
  {
    const row = (name) => db('SELECT id, state, created_at FROM jobs WHERE tech_name = ? AND customer_name = ?', [TAG, name])[0];
    const sliceRows = (id) => db('SELECT n, hash, state FROM slices WHERE job_id = ? ORDER BY n', [id]);
    const notFound = (e) => /not found/i.test(e.message);
    const nodeSays = async (hash) => {
      const inv = await cust('get_invoice', { payment_hash: hash }).then((r) => r.status, (e) => { if (notFound(e)) return 'NotFound'; throw e; });
      const pay = await tech('get_payment', { payment_hash: hash }).then((r) => r.status, (e) => { if (notFound(e)) return 'NotFound'; throw e; });
      return { inv, pay };
    };
    const ledgerTech = (id) => db("SELECT COALESCE(SUM(delta),0) AS t FROM ledger WHERE job_id = ? AND party = 'tech'", [id])[0].t;
    const body = (name) => ({ techName: TAG, customerName: name, payEvery: 'minute', window: { kind: 'relative', minutes: 15 } });
    const afterAge = async (name, ms) => { for (;;) { const r = row(name); if (r && Date.now() - r.created_at >= ms) return r; await sleep(1500); } };

    // (a) slow, but it works: the sweep must leave it alone
    setSetting('lock_delay_ms', 14_000);
    const a = api(new Browser(BASE), '/api/jobs', body('slow-ok'));
    const midA = await afterAge('slow-ok', 125_000);
    const heldMid = (await readNode(cust)).hashes;
    const lockedMid = sliceRows(midA.id).filter((s) => heldMid.has(s.hash)).length;
    log(`slow-ok: ${Math.round((Date.now() - midA.created_at) / 1000)} s old, state ${midA.state}, ${lockedMid} of 10 slices locked so far`);
    expect('slow lock: at over 2 minutes old the job is still `locking` (not swept away) with slices still going in', midA.state === 'locking' && lockedMid >= 8 && lockedMid <= 10);
    const resA = await a;
    expect('slow lock: it finishes locking and is offered', resA.status === 201, `${resA.status}`);
    const jobA = row('slow-ok');
    const heldA = (await readNode(cust)).hashes;
    expect('slow lock: all 10 slices are held on the nodes and none was cancelled', sliceRows(jobA.id).every((s) => s.state === 'held' && heldA.has(s.hash)));
    restoreSettings();
    await api(new Browser(BASE), `/api/c/${jobA.id}/decline`, {});
    await waitFor(() => row('slow-ok').state === 'done', 'slow-ok done', 90_000, 1000);
    expect('slow lock: declining it returns the bond once: ledger +10 for the technician, nothing locked', ledgerTech(jobA.id) === 10 && (await readNode(tech)).tlcs === 0);

    // (b) slow, then it fails: the bond comes back once, and nothing stays locked
    setSetting('lock_delay_ms', 25_000); setSetting('lock_fail_after', 6);
    const b = api(new Browser(BASE), '/api/jobs', body('slow-fail'));
    const midB = await afterAge('slow-fail', 125_000);
    log(`slow-fail: ${Math.round((Date.now() - midB.created_at) / 1000)} s old, state ${midB.state}`);
    expect('slow lock that will fail: still `locking` at over 2 minutes, not abandoned early', midB.state === 'locking');
    const resB = await b;
    restoreSettings();
    expect('slow lock that fails: the person is told nothing is held (502)', resB.status === 502 && /nothing is held/.test(resB.json.error), `${resB.status} ${resB.json.error}`);
    const jobB = row('slow-fail');
    await waitFor(() => row('slow-fail').state === 'done', 'slow-fail done', 120_000, 1000);
    const sB = sliceRows(jobB.id);
    const says = await Promise.all(sB.map((s) => nodeSays(s.hash)));
    const tlcB = [(await readNode(tech)).tlcs, (await readNode(cust)).tlcs];
    log(`slow-fail: ${sB.filter((s) => s.state === 'returned').length}/10 returned; nodes say ${says.map((x) => `${x.inv}/${x.pay}`).join(' ')}; ledger technician +${ledgerTech(jobB.id)}; locks left ${tlcB.join('/')}`);
    expect('slow lock that fails: all 10 returned, and the ledger credits the technician exactly once (+10)', sB.every((s) => s.state === 'returned') && ledgerTech(jobB.id) === 10);
    expect('slow lock that fails: nothing stays locked on either node, and no invoice is left able to be paid', tlcB[0] === 0 && tlcB[1] === 0 && says.every((x) => ['Cancelled', 'NotFound', 'Expired'].includes(x.inv) && ['Failed', 'NotFound'].includes(x.pay)));

    // (c) the app is killed while locking
    setSetting('lock_delay_ms', 20_000);
    const c = api(new Browser(BASE), '/api/jobs', body('slow-kill')).then((r) => r.status, () => 'connection lost');
    const midC = await afterAge('slow-kill', 50_000);
    const heldC = (await readNode(cust)).hashes;
    const lockedC = sliceRows(midC.id).filter((s) => heldC.has(s.hash)).length;
    ssh(`kill -9 ${unit('vouch-app').MainPID}`);
    log(`slow-kill: app force-killed ${Math.round((Date.now() - midC.created_at) / 1000)} s into locking`);
    log(`slow-kill: the request ended with: ${await c}`);
    restoreSettings();
    await appUp();
    await waitFor(() => row('slow-kill').state === 'done', 'slow-kill done', 120_000, 1000);
    const jobC = row('slow-kill');
    const sC = sliceRows(jobC.id);
    const saysC = await Promise.all(sC.map((s) => nodeSays(s.hash)));
    const tlcC = [(await readNode(tech)).tlcs, (await readNode(cust)).tlcs];
    log(`slow-kill: after restart ${sC.filter((s) => s.state === 'returned').length}/10 returned; locks left ${tlcC.join('/')}; ledger technician +${ledgerTech(jobC.id)}`);
    expect('app killed mid-locking: on restart the bond is returned, once, and nothing stays locked', lockedC >= 1 && lockedC <= 9 && sC.every((s) => s.state === 'returned') && ledgerTech(jobC.id) === 10 && tlcC[0] === 0 && tlcC[1] === 0 && saysC.every((x) => ['Cancelled', 'NotFound', 'Expired'].includes(x.inv)));
  }
  } // end of phases 1-5

  // ═════════ 6. Low balance: refill, crash safety, alert ═════════
  console.log('\n== tech funds: refill from cust, crash safety, low-balance alert');
  {
    const spend = async () => { const t = await readNode(tech), c = await readNode(cust); return { tech: t.channels.map((x) => x.local - x.offered), cust: c.channels.map((x) => x.local - x.offered), t, c }; };
    const userBalances = () => JSON.stringify(db('SELECT party, SUM(delta) AS t FROM ledger GROUP BY party ORDER BY party'));
    const H = await new Job().create(); // a bond held throughout
    const s0 = await spend();
    const ub0 = userBalances();
    const lowest = Math.min(...s0.tech);
    log(`before: tech spendable per channel ${s0.tech.join(' / ')}, cust ${s0.cust.join(' / ')}; 10 slices held`);
    const refills0 = db('SELECT COUNT(*) AS n FROM refills')[0].n;
    // threshold just above the lowest channel; amount 2: exactly one refill happens
    setSetting('refill_amount', 2); setSetting('refill_below', lowest + 1);
    await waitFor(() => db("SELECT COUNT(*) AS n FROM refills WHERE state = 'done'")[0].n > refills0, 'refill done', 60_000, 1000);
    setSetting('refill_below', 100);
    await sleep(1500);
    const s1 = await spend();
    const rows = db('SELECT * FROM refills ORDER BY id').slice(refills0);
    log(`refill rows: ${rows.map((r) => `#${r.id} ${r.amount} CKB ${r.state}`).join(', ')}; after: tech spendable ${s1.tech.join(' / ')}, cust ${s1.cust.join(' / ')}`);
    const moved = rows.filter((r) => r.state === 'done').reduce((a, r) => a + r.amount, 0);
    const sumA = (a) => a.reduce((x, y) => x + y, 0);
    expect(`refill: cust paid tech ${moved} CKB; tech spendable rose by exactly that and cust fell by exactly that`, moved === 2 && sumA(s1.tech) === sumA(s0.tech) + moved && sumA(s1.cust) === sumA(s0.cust) - moved);
    const heldOk = H.hashes.every((h) => s1.t.hashes.has(h) && s1.c.hashes.has(h)) && s1.t.tlcs === 10 && s1.c.tlcs === 10;
    expect('refill: the 10 held slices stayed held through it', heldOk);
    expect("refill: users' balances are unchanged, and the job's receipt is untouched", userBalances() === ub0 && (await H.custView()).slices.every((s) => s.state === 'held'));

    for (const point of ['refill_after_plan', 'refill_after_send']) {
      const a = await spend();
      const n0 = db('SELECT COUNT(*) AS n FROM refills')[0].n;
      const pidBefore = unit('vouch-app').MainPID, rbefore = unit('vouch-app').NRestarts;
      setSetting('crash_point', point); // first, so the refill that starts next is the one that dies
      setSetting('refill_amount', 1); setSetting('refill_below', Math.min(...a.tech) + 1);
      await waitFor(() => unit('vouch-app').NRestarts !== rbefore || unit('vouch-app').MainPID !== pidBefore, `app killed at ${point}`, 40_000, 400);
      setSetting('refill_below', 100); // the app is down or just back; this is read live
      log(`${point}: app killed during the refill; waiting for it to come back on its own`);
      await appUp();
      await waitFor(() => db("SELECT COUNT(*) AS n FROM refills WHERE state IN ('planned','sent')")[0].n === 0, 'refill settled', 60_000, 1000);
      await sleep(8000); // longer than a maintenance pass: a second refill would show up here
      const b = await spend();
      const rows2 = db('SELECT * FROM refills ORDER BY id').slice(n0);
      log(`${point}: refill rows ${rows2.map((r) => `#${r.id} ${r.amount} CKB ${r.state}`).join(', ')}; tech spendable ${sumA(a.tech)} -> ${sumA(b.tech)}, cust ${sumA(a.cust)} -> ${sumA(b.cust)}`);
      expect(`${point}: after the crash and restart the refill happened exactly once (1 row, +1 CKB to tech, -1 CKB from cust)`,
        rows2.length === 1 && rows2[0].state === 'done' && sumA(b.tech) === sumA(a.tech) + 1 && sumA(b.cust) === sumA(a.cust) - 1);
    }
    restoreSettings();

    // alert
    const posts = [];
    const srv = createServer((req, res) => { let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => { posts.push({ title: req.headers.title, body }); res.end('ok'); }); });
    await new Promise((r) => srv.listen(ALERT_SERVER_PORT, '127.0.0.1', r));
    const a0 = db('SELECT COUNT(*) AS n FROM alerts')[0].n;
    setSetting('alert_url', `http://127.0.0.1:${ALERT_SERVER_VIA}/alert`);
    setSetting('refill_below', 0); // refilling off: the alert is for when cust cannot refill
    setSetting('alert_below', 1_000_000);
    await waitFor(() => posts.length > 0, 'alert delivered', 40_000, 500);
    await sleep(22_000); // several maintenance passes: still only one
    const alerts = db('SELECT * FROM alerts ORDER BY id').slice(a0);
    log(`alert: ${alerts.length} recorded, ${posts.length} delivered: "${posts[0]?.body}"`);
    expect('alert: exactly one alert was raised and delivered over HTTP, however long the shortage lasts', alerts.length === 1 && posts.length === 1 && alerts[0].delivered === 1 && posts[0].title === 'Vouch alert');
    const stat = await status();
    const full = await api(new Browser(BASE), '/api/jobs', { techName: 'x', customerName: 'y', payEvery: 'minute', window: { kind: 'relative', minutes: 1 } });
    log(`new job while low: ${full.status} ${full.json.error}`);
    expect('alert: new jobs show a clear "full" message and lock nothing', stat.paused === true && full.status === 503 && /full/i.test(full.json.error) && (await status()).heldSlices === 10);
    const arr = await (async () => { H.cust = H.cust; await H.acceptOk(); return H.arrive(); })();
    const hv = await H.done(60_000);
    expect('alert: a running job still finishes while new jobs are paused', arr.status === 200 && hv.result === 'on_time');
    await verifyDone('job finished during the alert', H, hv, 0);
    restoreSettings(); // alert level and refill threshold back to what they were
    await waitFor(async () => (await status()).paused === false, 'alert cleared', 30_000, 1000);
    const again = new Job();
    await again.create();
    expect('alert: when funds are enough again, new jobs work again, and no second alert was sent', db('SELECT COUNT(*) AS n FROM alerts')[0].n === a0 + 1 && posts.length === 1);
    await api(again.cust, `/api/c/${again.id}/decline`, {});
    await verifyDone('job after the alert cleared', again, await again.done(60_000), 0);
    restoreSettings();
    srv.close();
  }

  // ═════════ 7. audit:locks ═════════
  console.log('\n== npm run audit:locks');
  {
    const run = () => spawnSync('node', ['scripts/audit-locks.mjs'], { encoding: 'utf8' });
    const hold = await new Job().create();
    const bad = run();
    console.log(bad.stdout.trim().split('\n').map((l) => '    | ' + l).join('\n'));
    expect('audit:locks with a bond held prints the held slices and exits with an error', bad.status === 1 && /10 held slices/.test(bad.stdout), `exit ${bad.status}`);
    await api(hold.cust, `/api/c/${hold.id}/decline`, {});
    await verifyDone('audit job', hold, await hold.done(60_000), 0);
    await sleep(2000);
    const good = run();
    console.log(good.stdout.trim().split('\n').map((l) => '    | ' + l).join('\n'));
    expect('audit:locks with no active jobs prints 0 held slices and exits 0', good.status === 0 && /^0 held slices$/m.test(good.stdout), `exit ${good.status}`);
  }

  // ═════════ end ═════════
  console.log('\n== Whole-run invariants');
  const Rn = await readNode(tech), Rcn = await readNode(cust);
  const total1 = sum(Rn, 'local') + sum(Rcn, 'local');
  log(`nodes at the end: tech local ${sum(Rn, 'local')}, cust local ${sum(Rcn, 'local')} (together ${total1}, was ${total0}); live locks ${Rn.tlcs}/${Rcn.tlcs}`);
  expect('nothing is left locked on either node', Rn.tlcs === 0 && Rcn.tlcs === 0 && sum(Rn, 'offered') === 0 && sum(Rcn, 'received') === 0);
  expect('no CKB was created or lost between the two nodes', total1 === total0);
  const unfinished = db("SELECT (SELECT COUNT(*) FROM jobs WHERE state != 'done') AS j, (SELECT COUNT(*) FROM slices WHERE state NOT IN ('paid','returned')) AS s, (SELECT COUNT(*) FROM refills WHERE state IN ('planned','sent')) AS r")[0];
  expect('the app has no unfinished job, slice or refill', unfinished.j === 0 && unfinished.s === 0 && unfinished.r === 0, JSON.stringify(unfinished));
  const dups = db("SELECT job_id, reason, COUNT(*) AS c FROM ledger WHERE reason LIKE 'slice%' GROUP BY job_id, reason HAVING c > 1");
  expect('no slice was credited twice, anywhere, in the whole database', dups.length === 0);
  const secrets = db('SELECT s.preimage FROM slices s JOIN jobs j ON j.id = s.job_id WHERE j.tech_name = ?', [TAG]).map((r) => r.preimage);
  expect(`none of this run's ${secrets.length} real slice secrets ever appeared in an API response (searched for the values, not a word)`, secrets.length >= 100 && !seen.some((s) => secrets.some((x) => s.includes(x) || s.includes(x.replace(/^0x/, '')))));
  restoreSettings();
  limitsBack();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('CHECK ABORTED:', e); abort(2); });
