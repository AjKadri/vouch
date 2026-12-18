// Slice 5 check, on the real server and the real nodes, through an SSH tunnel (the nodes' ports are closed to the internet).
// NOT RUN YET: it needs the owner's go-ahead, because it makes real testnet payments, pauses nothing for others but fills
// channels for about seven minutes, and restarts vouch-app once (to prove the slow-guessing count survives a restart).
//
// Run it only when nobody is using the app. It refuses to start if anything is held or unfinished, touches only jobs it creates
// (each carries a per-run name tag), turns the per-visitor limits off for its own run, checks the 10-minute answer time once at
// its real value, then shortens it (settings `answer_ms` and `answer_after_close_ms`), and puts every setting back.
//
//   node scripts/check-slice5.mjs
//
// Jobs are short: a 1-minute window and pay every 10 seconds, so one slice falls due every 10 s after the window closes.
// Times below are "late" = seconds after the window closed, on the SERVER's clock.
import { randomBytes } from 'node:crypto';
import { startTunnel, sleep, ssh, db, dbAsync, setSetting, restoreSettings, limitsOff, limitsBack, rpcOn, readNode, Browser, cleanupStuck } from './lib.mjs';

const P = { app: 31500, tech: 31527, cust: 31537 };
startTunnel(P);
const tech = rpcOn(P.tech), cust = rpcOn(P.cust);
const BASE = `http://127.0.0.1:${P.app}`;
const TAG = `Check ${randomBytes(4).toString('hex')}`;

const t0 = Date.now();
const log = (...a) => console.log(`[+${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const results = [];
function expect(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
function cleanup() {
  cleanupStuck(TAG);
  limitsBack();
  restoreSettings();
  db('UPDATE jobs SET ip_hash = NULL, visitor = NULL WHERE tech_name = ?', [TAG]);
}
function abort(code) {
  try { cleanup(); console.error("this run's unfinished jobs were ended and its settings restored"); } catch (e) { console.error('cleanup failed:', e.message); }
  process.exit(code);
}
process.on('SIGINT', () => abort(130));

const seen = []; // every API response with who got it, to prove no secret reached the wrong browser
const api = async (b, path, body) => { const r = await b.call(path, body); seen.push({ role: b.role ?? 'other', text: r.text }); return r; };
async function waitFor(fn, what, ms = 240_000, step = 300) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(step); }
}
const status = async () => (await fetch(`${BASE}/api/status`, { headers: { connection: 'close' } })).json();

/** Creates a job and locks its bond. Nobody has accepted yet, so no clock is running: create them all first, then accept together. */
async function mk(over = {}) {
  const J = { tech: new Browser(BASE), cust: new Browser(BASE), stranger: new Browser(BASE) };
  J.tech.role = 'tech'; J.cust.role = 'customer'; J.stranger.role = 'other';
  const r = await api(J.tech, '/api/jobs', { techName: TAG, customerName: 'Check Customer', payEvery: '10s', window: { kind: 'relative', minutes: 1 }, ...over });
  if (r.status !== 201) throw new Error(`could not create a job: ${r.status} ${JSON.stringify(r.json)}`);
  J.id = r.json.id; J.token = r.json.techToken;
  J.hashes = (await tv(J)).slices.map((s) => s.hash);
  return J;
}
/** The customer accepts: the window starts now. `late(ms)` sleeps until `ms` after the window closes, by the server's clock. */
async function accept(J) {
  const a = await api(J.cust, `/api/c/${J.id}/accept`, {});
  if (a.status !== 200) throw new Error(`accept failed: ${a.status}`);
  J.secret = a.json.privatePath.split('#')[1];
  J.closes = a.json.closesAt;
  J.off = a.json.serverNow - Date.now();
  J.late = (ms) => sleep(Math.max(0, J.closes + ms - (Date.now() + J.off)));
  return J;
}
const go = (jobs) => Promise.all(jobs.flat().map(accept));
const tv = async (J) => (await api(J.tech, `/api/t/${J.token}`)).json;
const cv = async (J) => (await api(J.cust, `/api/c/${J.id}`)).json;
const code = async (J) => (await cv(J)).code.value;
const wrongCode = (c) => c.slice(0, 5) + String((Number(c[5]) + 5) % 10);
const done = (J, ms = 200_000) => waitFor(async () => { const v = await tv(J); return v.state === 'done' ? v : null; }, `job ${J.id} done`, ms);
const post = (J, who, path, body = {}) => api(J[who], who === 'tech' ? `/api/t/${J.token}/${path}` : `/api/c/${J.id}/${path}`, body);
async function truth(hashes) {
  const inv = [], pay = [];
  for (const h of hashes) { inv.push((await cust('get_invoice', { payment_hash: h })).status); pay.push((await tech('get_payment', { payment_hash: h })).status); }
  const c = (a, k) => a.filter((x) => x === k).length;
  return { paid: c(inv, 'Paid'), cancelled: c(inv, 'Cancelled'), held: c(inv, 'Received'), success: c(pay, 'Success'), failed: c(pay, 'Failed') };
}
const ledgerOf = async (J) => Object.fromEntries((await dbAsync('SELECT party, SUM(delta) AS t FROM ledger WHERE job_id = ? GROUP BY party', [J.id])).map((x) => [x.party, x.t]));
/** A finished job: result, paid, returned, ledger and both nodes all agree. */
async function settled(name, J, want) {
  const v = await done(J);
  const n = await truth(J.hashes), l = await ledgerOf(J);
  const ok = v.result === want.result && v.paid === want.paid && v.returned === 10 - want.paid
    && n.paid === want.paid && n.success === want.paid && n.held === 0 && n.cancelled === 10 - want.paid
    && (l.customer ?? 0) === want.paid && l.tech === 10 - want.paid;
  expect(name, ok, `result ${v.result}, paid ${v.paid}, returned ${v.returned}; nodes ${n.paid} Paid / ${n.cancelled} Cancelled / ${n.held} held; ledger customer +${l.customer ?? 0}, tech net ${l.tech}`);
  return v;
}
async function expiries(hashes) {
  const out = {};
  for (const [tag, rpc] of [['tech', tech], ['cust', cust]])
    for (const c of (await rpc('list_channels')).channels)
      for (const t of c.pending_tlcs) if (hashes.includes(t.payment_hash) && !Object.values(t.status).includes('RemoveAckConfirmed')) out[`${tag}:${t.payment_hash}`] = t.expiry;
  return out;
}
const hoursLeft = (e) => (Number(BigInt(e)) - Date.now()) / 3.6e6;

(async () => {
  await sleep(2500);
  console.log(`\nSlice 5 check, ${new Date().toISOString()}\n`);
  const R0 = await readNode(tech), Rc0 = await readNode(cust);
  const total0 = [...R0.channels, ...Rc0.channels].reduce((a, c) => a + c.local, 0);
  if (R0.tlcs !== 0 || Rc0.tlcs !== 0 || db("SELECT id FROM jobs WHERE state != 'done'").length || (await status()).heldSlices !== 0) {
    console.error('REFUSING TO RUN: something is already held or unfinished. Run this only when nobody is using the app. Nothing was changed.');
    process.exit(3);
  }
  limitsOff();
  let strangers = 0;
  setInterval(async () => {
    try {
      const other = await dbAsync("SELECT id FROM jobs WHERE state != 'done' AND tech_name != ?", [TAG]);
      strangers = other.length ? strangers + 1 : 0;
      if (strangers >= 2) { console.error(`ABORTING: another user's job appeared (${other[0].id}). Ending only this run's own jobs.`); abort(4); }
    } catch {}
  }, 15_000).unref();
  expect('start: nothing locked on either node, the app holds nothing', true, `${total0} CKB in total`);

  {
    // The real answer time, before anything is shortened: an early tap, then cancel.
    const J = await mk();
    const offer = (await api(J.stranger, `/api/c/${J.id}`)).json;
    expect('before accepting, the customer is told the answer time: 10 minutes after the window closes', offer.answerAfterCloseMs === 600_000, `${offer.answerAfterCloseMs}`);
    await accept(J);
    const tap = await post(J, 'tech', 'here');
    expect('every 10 s: the answer deadline is 10 minutes after the window closes', tap.status === 200 && tap.json.answerBy === J.closes + 600_000, `${(tap.json.answerBy - J.closes) / 1000} s after`);
    await post(J, 'cust', 'cancel');
    await done(J);
    const again = await post(J, 'cust', 'claim', { secret: J.secret });
    expect('once the job has ended its private link is refused (410)', again.status === 410, `${again.status}`);
  }
  // Shortened for the rest of the run, so an unanswered "I'm here" ends with the bond period instead of after 10 minutes.
  setSetting('answer_ms', 20_000);
  setSetting('answer_after_close_ms', 0);

  // Phases A and B and the 20 wrong guesses of D run side by side (11 bonds); then C; then D's restart, alone.
  let A = {}, B = {}, D = {}, fails = 0;
  // ═════════ A. "I'm here" ═════════
  const phaseA = async () => {
  console.log("\n== A. \"I'm here\"");
  A = { yes: await mk(), notHere: await mk(), unconf: await mk(), minute: await mk({ payEvery: 'minute' }) };
  await go(Object.values(A));
  await Promise.all([
    (async () => { // tap at 0:25, yes at 0:50: the 2 due at the tap are paid, nothing is charged between
      const J = A.yes;
      await J.late(25_000);
      const tap = await post(J, 'tech', 'here');
      expect('every 10 s: the tap pauses the job', tap.status === 200 && (await tv(J)).state === 'paused');
      await J.late(50_000);
      const mid = await tv(J);
      expect('nothing beyond the 2 slices due at the tap was paid while paused (state paused)', mid.state === 'paused' && mid.paid <= 2);
      const y = await post(J, 'cust', 'confirm', { answer: 'yes' });
      expect('the customer says yes', y.status === 200 && y.json.result === 'late');
      await settled('tap at 0:25, yes at 0:50: 2 paid, 8 returned (counted from the tap)', J, { result: 'late', paid: 2 });
    })(),
    (async () => { // tap at 0:25, not here at 0:52 → 5 paid, clock runs again
      const J = A.notHere;
      await J.late(25_000);
      await post(J, 'tech', 'here');
      await J.late(52_000);
      const n = await post(J, 'cust', 'confirm', { answer: 'not_here' });
      expect('the customer says not here: the job is late again', n.status === 200 && ['late', 'accepted'].includes((await tv(J)).state));
      const five = await waitFor(async () => { const v = await tv(J); return v.paid >= 5 ? v : null; }, '5 paid after not here', 40_000);
      expect('"not here" at 0:52 pays the intervals missed: 5 in total, and the clock keeps running', five.paid === 5 || five.paid === 6);
      const again = await post(J, 'tech', 'here');
      expect('a second tap is refused (once per job)', again.status === 409);
      const arr = await post(J, 'tech', 'arrive', { code: await code(J) });
      expect('the technician can still confirm with the code', arr.status === 200);
      const v = await done(J);
      const n2 = await truth(J.hashes);
      expect('"not here" job ends consistent: paid slices match both nodes', v.result === 'late' && v.paid >= 5 && n2.paid === v.paid && n2.held === 0, `paid ${v.paid}`);
    })(),
    (async () => { // tap at 0:25, no answer: still answerable past tap+20 s, ends unconfirmed at the end of the bond period
      const J = A.unconf;
      await J.late(25_000);
      await post(J, 'tech', 'here');
      await J.late(70_000); // 45 s past the tap + 20 s answer time: but the bond period (100 s) is later, so still answerable
      const v70 = await tv(J);
      expect('still answerable after the 20 s answer time, because the bond period is longer', v70.state === 'paused' && v70.paid <= 2);
      await J.late(105_000);
      await settled('no answer: the rest returns at the end, result unconfirmed, 2 paid (what was due at the tap)', J, { result: 'unconfirmed', paid: 2 });
      const late = await post(J, 'cust', 'confirm', { answer: 'yes' });
      expect('answering afterwards is refused', late.status === 409 || late.status === 410);
    })(),
    (async () => { // every minute: tap at 2:30, yes at 3:00 → 2 paid, 8 returned
      const J = A.minute;
      await J.late(150_000);
      await post(J, 'tech', 'here');
      await J.late(180_000);
      await post(J, 'cust', 'confirm', { answer: 'yes' });
      await settled('every minute: tap at 2:30, yes at 3:00: 2 paid, 8 returned', J, { result: 'late', paid: 2 });
    })(),
  ]);

  };

  // ═════════ B. Running late ═════════
  const phaseB = async () => {
  console.log('\n== B. Running late (1-minute window, pay every 10 s; the smallest move is 1 minute)');
  B = { move: await mk(), after: await mk(), refuse: await mk(), silent: await mk(), edge: await mk() };
  await go(Object.values(B));
  await Promise.all([
    (async () => { // accepted; arrive 30 s after the original time: on time. Expiry unchanged.
      const J = B.move;
      const before = await expiries(J.hashes);
      const shortest = Math.min(...Object.values(before).map(hoursLeft));
      expect('before the move: the locks are seen on the nodes, every one at least 72 hours', Object.keys(before).length >= 10 && shortest >= 72, `shortest ${shortest.toFixed(2)} h`);
      const ask = await post(J, 'tech', 'late', { minutes: 1 });
      expect('the technician asks for 1 more minute', ask.status === 200);
      const pend = await cv(J);
      expect('the customer sees the old and the new time', pend.lateRequest?.status === 'pending' && pend.lateRequest.newClosesAt === J.closes + 60_000 && pend.lateRequest.originalClosesAt === J.closes);
      const acc = await post(J, 'cust', 'late', { accept: true });
      expect('the customer accepts', acc.status === 200);
      const t = await tv(J), c = await cv(J);
      expect('both pages show the new time', t.closesAt === J.closes + 60_000 && c.closesAt === J.closes + 60_000 && t.lateRequest.status === 'accepted');
      expect('a second request is refused: once per job', (await post(J, 'tech', 'late', { minutes: 1 })).status === 409);
      const after = await expiries(J.hashes);
      expect('after the move every lock is exactly as before: same expiry, still at least 72 hours', JSON.stringify(after) === JSON.stringify(before) && Math.min(...Object.values(after).map(hoursLeft)) >= 72);
      await J.late(30_000); // 30 s after the ORIGINAL time, 30 s before the new one
      expect('30 s after the original time the job is not late', (await tv(J)).state === 'accepted' && (await tv(J)).paid === 0);
      const arr = await post(J, 'tech', 'arrive', { code: await code(J) });
      expect('arrival is on time', arr.status === 200 && arr.json.result === 'on_time');
      await settled('accepted move, arrival 30 s after the original time: on time, 0 paid, 10 returned', J, { result: 'on_time', paid: 0 });
    })(),
    (async () => {
      const J = B.after;
      await post(J, 'tech', 'late', { minutes: 1 });
      await post(J, 'cust', 'late', { accept: true });
      await J.late(60_000 + 25_000); // 25 s after the NEW time: 2 due
      await post(J, 'tech', 'arrive', { code: await code(J) });
      await settled('accepted move, arrival 25 s after the new time: 2 paid, 8 returned', J, { result: 'late', paid: 2 });
    })(),
    (async () => {
      const J = B.refuse;
      await post(J, 'tech', 'late', { minutes: 1 });
      const no = await post(J, 'cust', 'late', { accept: false });
      expect('the customer refuses; the original time stands', no.status === 200 && (await tv(J)).closesAt === J.closes);
      expect('a second request is refused', (await post(J, 'tech', 'late', { minutes: 1 })).status === 409);
      await J.late(25_000);
      await post(J, 'tech', 'arrive', { code: await code(J) });
      await settled('refused, arrival 25 s after the original time: 2 paid, 8 returned', J, { result: 'late', paid: 2 });
    })(),
    (async () => {
      const J = B.silent;
      await post(J, 'tech', 'late', { minutes: 1 });
      await J.late(2_000);
      const v = await waitFor(async () => { const x = await tv(J); return x.lateRequest?.status === 'lapsed' ? x : null; }, 'request lapses', 20_000);
      expect('nobody answered: the request lapses when the original window closes, and the clock runs from the original time', v.closesAt === J.closes && ['late', 'accepted'].includes(v.state));
      expect('accepting is no longer possible', [409, 410].includes((await post(J, 'cust', 'late', { accept: true })).status));
      expect('the request is spent', (await post(J, 'tech', 'late', { minutes: 1 })).status === 409);
      await J.late(25_000);
      await post(J, 'tech', 'arrive', { code: await code(J) });
      await settled('never answered, arrival 25 s after the original time: 2 paid, 8 returned', J, { result: 'late', paid: 2 });
    })(),
    (async () => {
      const J = B.edge;
      await J.late(1_000);
      const after = await post(J, 'tech', 'late', { minutes: 1 });
      expect('asking after the original window closed is refused, with a message', after.status === 409 && /window has already closed/.test(after.json.error ?? ''));
      expect('and nothing changed', (await tv(J)).closesAt === J.closes && (await tv(J)).lateRequest === null);
      await post(J, 'tech', 'arrive', { code: await code(J) });
      await settled('after a refused request the job still finishes normally (0 paid: arrived 1 s late)', J, { result: 'late', paid: 0 });
    })(),
  ]);
  {
    const J = await mk({ window: { kind: 'relative', minutes: 15 } });
    await accept(J);
    const bad = [];
    for (const m of [61, 0, 1.5]) bad.push((await post(J, 'tech', 'late', { minutes: m })).status);
    expect('more than 60 minutes, zero and a fraction are refused (400)', bad.every((s) => s === 400), bad.join('/'));
    expect('and the one request was not used', (await tv(J)).lateRequest === null);
    await post(J, 'cust', 'cancel', {});
    await done(J);
  }
  {
    // 12-hour limit: a fixed time so late that 1 more minute would push the job past 12 hours from locking.
    const at = Date.now() + 12 * 3600_000 - 600_000 - 30_000; // a job keeps 10 minutes after its window closes
    const J = await mk({ window: { kind: 'fixed', at } });
    await accept(J);
    const r = await post(J, 'tech', 'late', { minutes: 1 });
    expect('a request that would break the 12-hour limit is refused (400) and changes nothing', r.status === 400 && /12-hour/.test(r.json.error ?? '') && (await tv(J)).lateRequest === null, `${r.status}`);
    expect('the customer ends that long job by cancelling (nothing paid, all 10 returned)', (await post(J, 'cust', 'cancel', {})).status === 200);
    await settled('12-hour job cancelled: 0 paid, 10 returned', J, { result: 'cancelled', paid: 0 });
  }

  {
    const J = await mk();
    await post(J, 'tech', 'withdraw');
    const seenByCustomer = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('an offer taken back tells whoever holds the link that the technician took it back', seenByCustomer.result === 'declined' && seenByCustomer.endedBy === 'tech' && !seenByCustomer.acceptedAt, `${seenByCustomer.result}/${seenByCustomer.endedBy}`);
    await done(J);
  }
  };

  // ═════════ D (first part). Twenty wrong codes over several minutes ═════════
  const guessing = async () => {
    D = { slow: await mk({ window: { kind: 'relative', minutes: 15 } }), other: await mk({ window: { kind: 'relative', minutes: 15 } }) };
    await go(Object.values(D));
    const J = D.slow;
    for (let i = 0; i < 20; i++) {
      const r = await post(J, 'tech', 'arrive', { code: wrongCode(await code(J)) });
      if (r.status === 400) fails++;
      await sleep(9_000); // 6-7 a minute: the 8-a-minute rule never trips
    }
  };

  await Promise.all([phaseA(), phaseB(), guessing()]);

  // ═════════ C. The customer cancels ═════════
  console.log('\n== C. The customer cancels');
  const C = { early: await mk(), asked: await mk(), after: await mk(), tap: await mk(), dbl: await mk(), arrived: await mk(), forge: await mk(), race: [await mk(), await mk(), await mk()] };
  await go(Object.values(C));
  await Promise.all([
    (async () => {
      const J = C.early;
      const r = await post(J, 'cust', 'cancel');
      await settled('cancel before the window closes: 0 paid, 10 returned, result cancelled', J, { result: 'cancelled', paid: 0 });
      expect('the cancel was a 200 "cancelled"', r.status === 200 && r.json.result === 'cancelled');
    })(),
    (async () => {
      const J = C.asked;
      await post(J, 'tech', 'late', { minutes: 1 });
      await post(J, 'cust', 'late', { accept: true });
      await post(J, 'cust', 'cancel');
      const v = await settled('accepted a new time, then cancelled before the window closed: 0 paid, 10 returned', J, { result: 'cancelled', paid: 0 });
      expect('the technician sees "cancelled" with the amounts', v.result === 'cancelled' && v.paid === 0 && v.returned === 10);
    })(),
    (async () => {
      const J = C.after;
      await J.late(25_000);
      const pre = await cv(J);
      expect('the cancel screen says what stays paid and what returns (counted now)', pre.cancelNow && pre.cancelNow.stayPaid + pre.cancelNow.returned === 10 && pre.cancelNow.stayPaid >= 2, JSON.stringify(pre.cancelNow));
      await post(J, 'cust', 'cancel');
      await settled('every 10 s: cancel 0:25 after the window closes: 2 paid, 8 returned, result cancelled (not late)', J, { result: 'cancelled', paid: 2 });
    })(),
    (async () => {
      const J = C.tap;
      await J.late(25_000);
      await post(J, 'tech', 'here');
      await J.late(45_000);
      await post(J, 'cust', 'cancel');
      await settled('tap at 0:25, cancel at 0:45: the 2 slices due at the tap stay paid, the 2 since are not charged', J, { result: 'cancelled', paid: 2 });
    })(),
    (async () => {
      const J = C.dbl;
      const rs = await Promise.all([post(J, 'cust', 'cancel'), post(J, 'cust', 'cancel'), post(J, 'cust', 'cancel')]);
      await done(J);
      expect('three taps at once give one result', rs.every((r) => r.status === 200 && r.json.result === 'cancelled') && (await dbAsync('SELECT COUNT(*) AS c FROM ledger WHERE job_id = ? AND reason LIKE ?', [J.id, '%returned']))[0].c === 10);
      await settled('triple-tap cancel: 10 returned once, 0 paid', J, { result: 'cancelled', paid: 0 });
    })(),
    (async () => {
      const J = C.arrived;
      await J.late(25_000);
      await post(J, 'tech', 'arrive', { code: await code(J) });
      const r = await post(J, 'cust', 'cancel');
      expect('cancel after arrival is confirmed is refused with a clear message', r.status === 409 && /arrival has already been confirmed/.test(r.json.error ?? ''));
      await settled('the arrival stood: late, 2 paid', J, { result: 'late', paid: 2 });
      expect('and after it finished', (await post(J, 'cust', 'cancel')).status === 409);
    })(),
    (async () => {
      const J = C.forge;
      const forged = new Browser(BASE); forged.jar[`vc_${J.id}`] = 'not-the-secret'; forged.role = 'other';
      const bad = async (state) => {
        const before = JSON.stringify(await dbAsync('SELECT * FROM jobs WHERE id = ?', [J.id]));
        const codes = [];
        for (const who of [J.tech, J.stranger, forged]) {
          for (const [p, b] of [['cancel', {}], ['decline', {}], ['confirm', { answer: 'yes' }], ['confirm', { answer: 'not_here' }], ['late', { accept: true }]]) codes.push((await api(who, `/api/c/${J.id}/${p}`, b)).status);
        }
        const same = JSON.stringify(await dbAsync('SELECT * FROM jobs WHERE id = ?', [J.id])) === before;
        expect(`from a browser that didn't accept, every cancel/decline/answer is refused (403) and the ${state} job is unchanged`, codes.every((c) => c === 403) && same, codes.join(','));
      };
      await bad('accepted');
      await J.late(15_000); await bad('late');
      await post(J, 'tech', 'here');
      await bad('paused');
      const other = await api(J.stranger, `/api/c/${J.id}`);
      expect('another browser on the link sees "already accepted on another device", no cancel, no code', other.json.state === 'accepted_elsewhere' && !('code' in other.json) && !('cancelNow' in other.json));
      expect('the accepting browser can cancel it', (await post(J, 'cust', 'cancel')).status === 200);
      await done(J);
    })(),
    ...C.race.map(async (J, i) => { // cancel against the arrival code, "not here" and a due slice, around slice 2's due time
      await J.late(20_000 - 40 + i * 40 - 40); // three runs around the due time: -80, -40, 0 ms
      const c = await code(J);
      if (i === 0) await Promise.all([post(J, 'cust', 'cancel'), post(J, 'tech', 'arrive', { code: c })]);
      else if (i === 1) { await post(J, 'tech', 'here'); await Promise.all([post(J, 'cust', 'cancel'), post(J, 'cust', 'confirm', { answer: 'not_here' })]); }
      else await post(J, 'cust', 'cancel');
      const v = await done(J);
      const n = await truth(J.hashes), l = await ledgerOf(J);
      expect(`race ${i + 1} (${['cancel vs arrival code', 'cancel vs "not here"', 'cancel at a due slice'][i]}): exactly one final result, paid + returned = 10, nodes and ledger agree`,
        ['cancelled', 'late'].includes(v.result) && v.paid + v.returned === 10 && n.paid === v.paid && n.held === 0 && (l.customer ?? 0) === v.paid && l.tech === 10 - v.paid, `result ${v.result}, paid ${v.paid}`);
    }),
  ]);

  // ═════════ D (second part). The slowdown and a restart, alone: the restart must not touch other jobs ═════════
  console.log('\n== D. The arrival code cannot be guessed quickly, and the count survives a restart');
  {
    const J = D.slow, O = D.other;
    expect('20 wrong codes over several minutes were each answered 400', fails === 20, `${fails}`);
    const dbFails = (await dbAsync('SELECT code_fails AS c FROM jobs WHERE id = ?', [J.id]))[0].c;
    expect('the app saved the count in its database', dbFails === 20, `${dbFails}`);
    const r21 = await post(J, 'tech', 'arrive', { code: wrongCode(await code(J)) });
    expect('the 21st attempt gets one go (400, wrong)', r21.status === 400);
    const r22 = await post(J, 'tech', 'arrive', { code: await code(J) });
    expect('the 22nd in that minute is refused (429), even with the right code, and says when to try again', r22.status === 429 && Number(r22.json.retryAfterSeconds) > 0 && /[Tt]ry again in \d+ second/.test(r22.json.error), `${r22.status} ${r22.json.error}`);
    log('restarting vouch-app (its own unit only) to prove the slowdown survives a restart');
    ssh('systemctl restart vouch-app');
    await waitFor(async () => { try { return (await fetch(`${BASE}/api/health`, { headers: { connection: 'close' } })).ok; } catch { return false; } }, 'app back', 60_000, 1000);
    const r23 = await post(J, 'tech', 'arrive', { code: await code(J) });
    expect('after the restart it is still one attempt a minute (429)', r23.status === 429, `${r23.status}`);
    const other = await post(O, 'tech', 'arrive', { code: await code(O) });
    expect("another job's right code works at once during the slowdown", other.status === 200 && other.json.result === 'on_time');
    await sleep(61_000);
    const ok = await post(J, 'tech', 'arrive', { code: await code(J) });
    expect('the right code works at the next allowed attempt', ok.status === 200);
    await settled('the slowed job ended on time with all 10 returned', J, { result: 'on_time', paid: 0 });
    await settled("the other job ended on time with all 10 returned", O, { result: 'on_time', paid: 0 });
  }

  // ═════════ end ═════════
  console.log('\n== End');
  cleanup();
  const Rn = await readNode(tech), Rcn = await readNode(cust);
  const total1 = [...Rn.channels, ...Rcn.channels].reduce((a, c) => a + c.local, 0);
  expect('nothing is left locked on either node', Rn.tlcs === 0 && Rcn.tlcs === 0);
  expect('no CKB was created or lost between the two nodes', total1 === total0, `${total0} -> ${total1}`);
  const unfinished = db("SELECT (SELECT COUNT(*) FROM jobs WHERE state != 'done') AS j, (SELECT COUNT(*) FROM slices WHERE state NOT IN ('paid','returned')) AS s")[0];
  expect('the app has no unfinished job or slice', unfinished.j === 0 && unfinished.s === 0, JSON.stringify(unfinished));
  const secrets = db('SELECT s.preimage FROM slices s JOIN jobs j ON j.id = s.job_id WHERE j.tech_name = ?', [TAG]).map((r) => r.preimage);
  expect(`none of this run's ${secrets.length} real slice secrets ever appeared in an API response`, secrets.length >= 100 && !seen.some((r) => secrets.some((x) => r.text.includes(x) || r.text.includes(x.replace(/^0x/, '')))));
  const custSecrets = [...Object.values(A), ...Object.values(B), ...Object.values(C).flat(), ...Object.values(D)].map((j) => j?.secret).filter(Boolean);
  expect("no customer secret was ever sent to a technician's browser or a stranger's", custSecrets.length >= 15 && !seen.filter((r) => r.role !== 'customer').some((r) => custSecrets.some((x) => r.text.includes(x))), `${seen.filter((r) => r.role !== 'customer').length} responses searched`);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('CHECK ABORTED:', e); abort(2); });
