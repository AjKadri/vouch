// Slice 4 check. A stranger's path through the PUBLIC address (Caddy and all), compared with what the app's database and the
// two Fiber nodes say. Reaches the nodes and the database through an SSH tunnel (their ports are closed to the internet).
//
// Run it only when nobody is using the app: it fills every channel for a short while, and it refuses to start if anything is
// held. It touches only jobs it creates (they carry a per-run name tag) and puts back every setting it changes.
//
//   VOUCH_PUBLIC=https://vouch.ajkadri.dev node scripts/check-slice4.mjs
import { createHmac, randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { startTunnel, sleep, ssh, db, setSetting, restoreSettings, rpcOn, readNode, Browser, cleanupStuck } from './lib.mjs';

const PUBLIC = (process.env.VOUCH_PUBLIC ?? 'https://vouch.ajkadri.dev').replace(/\/$/, '');
const PUBLIC_HOST = new URL(PUBLIC).hostname;
const P = { app: 31400, tech: 31227, cust: 31327 };
startTunnel(P);
const tech = rpcOn(P.tech), cust = rpcOn(P.cust);
const TAG = `Check ${randomBytes(4).toString('hex')}`;
const LOCAL = `http://127.0.0.1:${P.app}`;

const t0 = Date.now();
const log = (...a) => console.log(`[+${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s]`, ...a);
const results = [];
function expect(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
function abort(code) {
  try { cleanup(); console.error("this run's unfinished jobs were ended and its settings restored"); } catch (e) { console.error('cleanup failed:', e.message); }
  process.exit(code);
}
process.on('SIGINT', () => abort(130));
/** Ends this run's own unfinished jobs, drops them from the per-address counts (so testing doesn't use up a real visitor's day), and restores settings. */
function cleanup() {
  cleanupStuck(TAG);
  restoreSettings();
  db('UPDATE jobs SET ip_hash = NULL, visitor = NULL WHERE tech_name = ?', [TAG]);
}

// Every API response, with who received it: 'customer' browsers may hold the customer's secret, nobody else may.
const seen = [];
const api = async (b, path, body) => { const r = await b.call(path, body); seen.push({ role: b.role ?? 'other', text: r.text }); return r; };
const asTech = (b) => { b.role = 'tech'; return b; };
const asCust = (b) => { b.role = 'customer'; return b; };
async function waitFor(fn, what, ms = 180_000, step = 400) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(step); }
}
const status = async () => (await fetch(`${LOCAL}/api/status`, { headers: { connection: 'close' } })).json();
const newJob = (b, over = {}) => api(b, '/api/jobs', { techName: TAG, customerName: 'Check Customer', payEvery: '10s', window: { kind: 'relative', minutes: 1 }, ...over });
const view = async (job) => (await api(job.tech, `/api/t/${job.token}`)).json;
const done = (job, ms = 120_000) => waitFor(async () => { const v = await view(job); return v.state === 'done' ? v : null; }, `job ${job.id} done`, ms);
async function truth(hashes) {
  const inv = [], pay = [];
  for (const h of hashes) { inv.push((await cust('get_invoice', { payment_hash: h })).status); pay.push((await tech('get_payment', { payment_hash: h })).status); }
  const c = (a, k) => a.filter((x) => x === k).length;
  return { paid: c(inv, 'Paid'), cancelled: c(inv, 'Cancelled'), held: c(inv, 'Received'), success: c(pay, 'Success'), failed: c(pay, 'Failed') };
}
// ip hashing, copied from the idea in src/server/limits.ts, so the check does not trust the code it checks
function ipKey(ip) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return full.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
}
const ipHashOf = (salt, ip) => createHmac('sha256', salt).update(ipKey(ip)).digest('hex').slice(0, 24);
const portOpen = (host, port) => new Promise((res) => {
  const s = connect({ host, port, timeout: 4000 });
  s.on('connect', () => { s.destroy(); res(true); });
  s.on('timeout', () => { s.destroy(); res(false); });
  s.on('error', () => res(false));
});
/** Settle a withdrawn or finished job: wait for `done`. */
async function release(jobs) { for (const j of jobs) await done(j, 90_000); }

(async () => {
  await sleep(2500);
  console.log(`\nSlice 4 check, ${new Date().toISOString()}\npublic address: ${PUBLIC}\n`);

  // ───────── start: quiet app, nothing held ─────────
  const R0 = await readNode(tech), Rc0 = await readNode(cust);
  const total0 = [...R0.channels, ...Rc0.channels].reduce((a, c) => a + c.local, 0);
  const foreign = db("SELECT id FROM jobs WHERE state != 'done'");
  if (R0.tlcs !== 0 || Rc0.tlcs !== 0 || foreign.length || (await status()).heldSlices !== 0) {
    console.error(`REFUSING TO RUN: something is already held or unfinished (${R0.tlcs}/${Rc0.tlcs} locks, ${foreign.length} unfinished jobs). Run this only when nobody is using the app. Nothing was changed.`);
    process.exit(3);
  }
  const limitSetting = db("SELECT value FROM settings WHERE key = 'guest_limits'")[0]?.value;
  if (limitSetting === '0') setSetting('guest_limits', 1); // this check tests the limits, so they must be on
  expect('start: nothing locked on either node, app holds nothing, limits are on', true, `tech local+cust local ${total0} CKB`);
  let strangers = 0;
  setInterval(() => {
    try {
      const other = db("SELECT id FROM jobs WHERE state != 'done' AND tech_name != ?", [TAG]);
      strangers = other.length ? strangers + 1 : 0;
      if (strangers >= 2) { console.error(`ABORTING: another user's job appeared (${other[0].id}). Ending only this run's own jobs.`); abort(4); }
    } catch {}
  }, 15_000).unref();
  const alertsBefore = db('SELECT COALESCE(MAX(id),0) AS m FROM alerts')[0].m;
  const alertConfigured = db("SELECT COUNT(*) AS c FROM settings WHERE key = 'alert_url'")[0].c === 1;

  // ═════════ 1. A stranger creates a job, no account, from the public address ═════════
  console.log('\n== 1. Create a job in a fresh browser, no account');
  const J = { tech: asTech(new Browser(PUBLIC)), cust: asCust(new Browser(PUBLIC)) };
  {
    const home = await fetch(`${PUBLIC}/`);
    const html = await home.text();
    expect('the home page loads over https and is the app', home.status === 200 && /id="root"/.test(html) && /viewport/.test(html));
    const http = await fetch(`http://${PUBLIC_HOST}/`, { redirect: 'manual' });
    expect('plain http redirects to https', [301, 302, 307, 308].includes(http.status) && (http.headers.get('location') ?? '').startsWith('https://'), `${http.status}`);
    const r = await newJob(J.tech);
    expect('job created with no account: 201, an id and a technician link', r.status === 201 && r.json.id && r.json.techToken, `${r.status}`);
    J.id = r.json.id; J.token = r.json.techToken;
    const v = await view(J);
    J.hashes = v.slices.map((s) => s.hash);
    expect('bond is locked: 10 slices held, link ready to share, state offered', v.state === 'offered' && v.slices.length === 10 && v.slices.every((s) => s.state === 'held') && v.customerPath === `/c/${J.id}`);
    const inv = await Promise.all(J.hashes.map((h) => cust('get_invoice', { payment_hash: h })));
    expect('the customer node really holds all 10 invoices as Received', inv.every((i) => i.status === 'Received'));
    const raw = await fetch(`${PUBLIC}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const cookies = raw.headers.getSetCookie().join(' | ');
    expect('the page for the technician loads', (await fetch(`${PUBLIC}/t/${J.token}`)).status === 200);
    expect('over https the visitor cookie is HttpOnly, Secure and SameSite=Lax (the app sees https behind Caddy)', /vv=/.test(cookies) && /HttpOnly/i.test(cookies) && /Secure/i.test(cookies) && /SameSite=Lax/i.test(cookies), cookies.replace(/vv=[^;]+/, 'vv=…'));
    void raw.text();
  }

  // ═════════ 2. Link previews don't accept ═════════
  console.log('\n== 2. Link previews (WhatsApp and friends) read, and change nothing');
  {
    const before = JSON.stringify(db('SELECT * FROM jobs WHERE id = ?', [J.id])[0]);
    const agents = ['WhatsApp/2.24.8.80 A', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', 'Twitterbot/1.0', 'Slackbot-LinkExpanding 1.0', 'TelegramBot (like TwitterBot)'];
    let allGood = true, anyCookie = false, leak = false;
    for (const ua of agents) {
      for (const method of ['GET', 'HEAD']) {
        const r = await fetch(`${PUBLIC}/c/${J.id}`, { method, headers: { 'user-agent': ua } });
        const body = method === 'GET' ? await r.text() : '';
        if (r.headers.getSetCookie().length) anyCookie = true;
        if (r.status !== 200 || (method === 'GET' && !/property="og:title"/.test(body))) allGood = false;
        if (method === 'GET' && (body.includes(TAG) || body.includes('Check Customer') || body.includes(J.token))) leak = true;
      }
      await fetch(`${PUBLIC}/api/c/${J.id}`, { headers: { 'user-agent': ua } }).then((r) => r.text());
    }
    expect('every preview fetch (GET and HEAD, 5 crawlers) gets the page with preview tags', allGood);
    expect('the preview names nobody and carries no secret, and sets no cookie', !leak && !anyCookie);
    const after = JSON.stringify(db('SELECT * FROM jobs WHERE id = ?', [J.id])[0]);
    expect('after all those fetches the job is byte-for-byte unchanged: still offered, nobody accepted', before === after && JSON.parse(after).state === 'offered' && JSON.parse(after).cust_token_hash === null);
    const page = await (await fetch(`${PUBLIC}/c/${J.id}`)).text();
    expect('the page asks search engines not to index it', /noindex/.test(page) && /noindex/.test((await fetch(`${PUBLIC}/c/${J.id}`)).headers.get('x-robots-tag') ?? ''));
  }

  // ═════════ 3. Customer accepts; sees the code and a live clock ═════════
  console.log('\n== 3. Customer opens the link, accepts, sees the code and the clock');
  let acceptedAtServer;
  {
    const offer = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('before accepting: sees the promise, "pays every 10 seconds", 10 slices locked, no code', offer.viewer === 'visitor' && offer.payEveryLabel === 'every 10 seconds' && offer.slices.length === 10 && !offer.code);
    const acc = await api(J.cust, `/api/c/${J.id}/accept`, {});
    J.secret = J.cust.jar[`vc_${J.id}`];
    acceptedAtServer = acc.json.acceptedAt;
    J.closes = acc.json.closesAt;
    expect('accepts: sees a 6-digit arrival code, a close time 60 s away, and the server clock', acc.status === 200 && /^\d{6}$/.test(acc.json.code?.value) && Math.abs(acc.json.closesAt - acc.json.serverNow - 60_000) < 3000 && acc.json.viewer === 'customer', `closes in ${Math.round((acc.json.closesAt - acc.json.serverNow) / 1000)} s`);
    const v2 = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('the page the customer polls keeps the code fresh and the clock moving', v2.code.expiresAt > v2.serverNow && v2.serverNow >= acc.json.serverNow);
  }
  // From here the 10 s job runs: slice 1 falls due 70 s after accepting. Watch for it while doing everything else.
  let firstPaid = null;
  const watcher = (async () => {
    for (;;) {
      const v = await view(J);
      if (v.slices.some((s) => s.state === 'paid') && !firstPaid) { firstPaid = v.serverNow - acceptedAtServer; return; }
      if (v.state === 'done') return;
      await sleep(400);
    }
  })();

  // ═════════ 4. The customer's private link ═════════
  console.log("\n== 4. The customer's private link");
  {
    const mine = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('the accepting browser is given a private link: /c/<id>#<its own secret>', mine.privatePath === `/c/${J.id}#${J.secret}`);
    const tv = await api(J.tech, `/api/t/${J.token}`);
    const stranger = new Browser(PUBLIC);
    const sv = await api(stranger, `/api/c/${J.id}`);
    const forged = new Browser(PUBLIC); forged.jar[`vc_${J.id}`] = 'forged';
    const fv = await api(forged, `/api/c/${J.id}`);
    expect("the technician's page data, a stranger's view and a forged cookie never contain the secret, the private link or a code", [tv.text, sv.text, fv.text].every((t) => !t.includes(J.secret) && !/privatePath/.test(t) && !/"code"/.test(t)) && sv.json.state === 'accepted_elsewhere');
    const notCustomer = seen.filter((r) => r.role !== 'customer');
    expect("across every response the technician's side and strangers received so far, the customer's secret never appears", !notCustomer.some((r) => r.text.includes(J.secret)), `${notCustomer.length} responses searched`);
    expect("the technician's page only offers the customer link (/c/<id>), which holds no secret", tv.json.customerPath === `/c/${J.id}` && !JSON.stringify(tv.json).includes(J.secret));
  }

  // ═════════ 5. Reload both pages and reopen from the private links ═════════
  console.log('\n== 5. Reload both pages, and reopen from the private links');
  {
    const a = (await api(J.cust, `/api/c/${J.id}`)).json;
    const T2 = new Browser(PUBLIC);
    const t2 = (await api(T2, `/api/t/${J.token}`)).json;
    const t1 = await view(J);
    expect("the technician's private link in a brand-new browser shows the same job and state", t2.id === J.id && t2.state === t1.state && t2.closesAt === t1.closesAt && JSON.stringify(t2.slices.map((s) => s.state)) === JSON.stringify(t1.slices.map((s) => s.state)));
    const C2 = asCust(new Browser(PUBLIC));
    const before = (await api(C2, `/api/c/${J.id}`)).json;
    expect('a new browser without the secret sees "accepted on another device": no code, no cancel', before.state === 'accepted_elsewhere' && !before.code);
    const bad = await api(new Browser(PUBLIC), `/api/c/${J.id}/claim`, { secret: 'wrong-secret' });
    expect('a wrong secret is refused (403) and nothing changes', bad.status === 403 && (await view(J)).state === t1.state);
    const claim = await api(C2, `/api/c/${J.id}/claim`, { secret: J.secret });
    const b = (await api(C2, `/api/c/${J.id}`)).json;
    expect("the customer's private link in a new browser: same job, same state, the code works", claim.status === 200 && b.viewer === 'customer' && b.closesAt === a.closesAt && b.state === a.state && b.payEvery === a.payEvery && /^\d{6}$/.test(b.code.value));
    const same = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('a reload in the first browser still shows the same job', same.viewer === 'customer' && same.closesAt === a.closesAt);
  }

  // ═════════ 6. Limits, and the visitor's real address ═════════
  console.log("\n== 6. A second active bond, per-address limits, and the visitor's real address");
  const extra = [];
  {
    const again = await newJob(J.tech);
    expect('same visitor, second active bond: 429 with a clear message, nothing locked', again.status === 429 && /already have a bond locked/.test(again.json.error) && (await status()).heldSlices === 10, again.json.error);
    // seven more visitors from this address make eight active bonds, then the ninth is refused
    for (let i = 0; i < 7; i++) {
      const b = asTech(new Browser(PUBLIC));
      const r = await newJob(b);
      if (r.status !== 201) throw new Error(`extra job ${i} failed: ${r.status} ${r.text}`);
      extra.push({ tech: b, id: r.json.id, token: r.json.techToken });
    }
    const ninth = await newJob(new Browser(PUBLIC));
    expect('a ninth visitor from the same network address: 429, "your network", with when to try again', ninth.status === 429 && /Your network/.test(ninth.json.error) && /within \d+ (second|minute)/.test(ninth.json.error), ninth.json.error);
    const spoof = await fetch(`${PUBLIC}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '203.0.113.78' }, body: JSON.stringify({ techName: TAG, customerName: 'Spoof', payEvery: '10s', window: { kind: 'relative', minutes: 1 } }) });
    const sp = await spoof.json();
    expect('claiming another address with X-Forwarded-For does not get past the limit', spoof.status === 429 && /Your network/.test(sp.error), `${spoof.status}`);

    const salt = db("SELECT value FROM meta WHERE key = 'ip_salt'")[0].value;
    const macIp = ssh('echo $SSH_CLIENT').trim().split(' ')[0];
    const rows = db('SELECT id, ip_hash FROM jobs WHERE id IN (?,?,?)', [J.id, extra[0].id, extra[1].id]);
    const loopback = ipHashOf(salt, '127.0.0.1');
    expect(`jobs created from this Mac are counted under this Mac's address (${macIp}), not under Caddy's 127.0.0.1`, rows.length === 3 && rows.every((r) => r.ip_hash === ipHashOf(salt, macIp) && r.ip_hash !== loopback), `${rows.map((r) => r.ip_hash.slice(0, 6)).join(',')} vs expected ${ipHashOf(salt, macIp).slice(0, 6)}`);
    expect('the database holds a keyed hash, never the address', !JSON.stringify(db('SELECT * FROM jobs WHERE tech_name = ?', [TAG])).includes(macIp));

    // The server calling its own public address: a different visitor to Caddy, so a different counter, and not blocked.
    const serverIp = ssh("ip -4 -o addr show scope global dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1").trim();
    const body = JSON.stringify({ techName: TAG, customerName: 'From the server', payEvery: '10s', window: { kind: 'relative', minutes: 1 } });
    const out = ssh(`curl -s -X POST https://${PUBLIC_HOST}/api/jobs -H 'content-type: application/json' --data-binary @-`, body);
    const srv = JSON.parse(out);
    const srvRow = srv.id ? db('SELECT ip_hash FROM jobs WHERE id = ?', [srv.id])[0] : null;
    expect(`a request from another address (the server itself, ${serverIp}) gets its own counter: allowed, and stored under that address`, !!srvRow && srvRow.ip_hash === ipHashOf(salt, serverIp) && srvRow.ip_hash !== ipHashOf(salt, macIp), srv.error ?? '');
    if (srv.id) extra.push({ id: srv.id, token: srv.techToken, tech: asTech(new Browser(PUBLIC)) });

    // take the extra offers back: whole bonds return
    for (const e of extra) await api(e.tech, `/api/t/${e.token}/withdraw`, {});
    await release(extra);
    const ev = await Promise.all(extra.map((e) => api(e.tech, `/api/t/${e.token}`)));
    expect('the technician takes the extra unaccepted offers back: each ends declined, 0 paid, 10 returned', ev.every((r) => r.json.result === 'declined' && r.json.paid === 0 && r.json.returned === 10));
    const wd = await api(J.tech, `/api/t/${J.token}/withdraw`, {});
    expect('but an accepted job can not be taken back by the technician (409), and nothing changes', wd.status === 409 && (await view(J)).state !== 'declined');
  }

  // ═════════ 7. First payment about 70 s after accepting; finish the job ═════════
  console.log('\n== 7. 1-minute window, pays every 10 seconds: first payment about 70 s after accepting');
  await watcher;
  {
    expect(`the first slice was Paid ${(firstPaid / 1000).toFixed(1)} s after the customer accepted (expected about 70 s)`, firstPaid >= 69_000 && firstPaid <= 76_000);
    const code = (await api(J.cust, `/api/c/${J.id}`)).json.code.value;
    const arr = await api(J.tech, `/api/t/${J.token}/arrive`, { code });
    const fin = await done(J);
    const n = await truth(J.hashes);
    const paid = fin.slices.filter((s) => s.state === 'paid').length;
    log(`job 1: arrival ${JSON.stringify(arr.json)}, ${paid} paid, nodes ${n.paid} Paid / ${n.cancelled} Cancelled`);
    expect('arrival with the customer\'s code ends it: late, paid slices match both nodes, the rest returned', arr.status === 200 && fin.result === 'late' && paid >= 1 && paid <= 2 && n.paid === paid && n.success === paid && n.cancelled === 10 - paid && n.failed === 10 - paid && n.held === 0);
    const cv = (await api(J.cust, `/api/c/${J.id}`)).json;
    expect('the customer sees what they received, and no slice is marked lost', cv.paid === paid && cv.lost === 0 && fin.lost === 0);
  }

  let LSECRET;
  const L_secret = () => LSECRET;
  // ═════════ 8. Review finding 6 on the real nodes: an owed slice whose lock is gone ═════════
  console.log('\n== 8. An owed slice whose lock is gone (review finding 6), on the real nodes');
  {
    const L = { tech: asTech(new Browser(PUBLIC)), cust: asCust(new Browser(PUBLIC)) };
    const r = await newJob(L.tech);
    L.id = r.json.id; L.token = r.json.techToken;
    L.hashes = (await view(L)).slices.map((s) => s.hash);
    const acc = await api(L.cust, `/api/c/${L.id}/accept`, {});
    L.closes = acc.json.closesAt;
    L.secret = L.cust.jar[`vc_${L.id}`];
    LSECRET = L.secret;
    // Someone cancels slice 1's invoice on the customer node, behind the app's back.
    await cust('cancel_invoice', { payment_hash: L.hashes[0] });
    const inv1 = await waitFor(async () => { const s = (await cust('get_invoice', { payment_hash: L.hashes[0] })).status; const p = (await tech('get_payment', { payment_hash: L.hashes[0] })).status; return s === 'Cancelled' && p === 'Failed' ? { s, p } : null; }, 'slice 1 lock gone on both nodes', 30_000);
    log(`slice 1: invoice ${inv1.s}, tech's payment ${inv1.p}: the lock is gone`);
    const mid = await waitFor(async () => { const v = await view(L); return v.lost === 1 ? v : null; }, 'slice 1 recorded as lost', 120_000);
    expect('slice 1 became returned and flagged lost, not paid; the technician is told', mid.slices[0].state === 'returned' && mid.slices[0].lost === true && mid.paid === 0, `${JSON.stringify(mid.slices[0])}`);
    const cmid = (await api(L.cust, `/api/c/${L.id}`)).json;
    expect('the customer is told too, and shows nothing paid for it', cmid.lost === 1 && cmid.slices[0].state === 'returned' && cmid.slices[0].lost === true);
    await waitFor(async () => (await view(L)).paid >= 1, 'slice 2 paid', 60_000);
    const code = (await api(L.cust, `/api/c/${L.id}`)).json.code.value;
    await api(L.tech, `/api/t/${L.token}/arrive`, { code });
    const fin = await done(L);
    const n = await truth(L.hashes);
    const paid = fin.slices.filter((s) => s.state === 'paid').map((s) => s.n);
    const ledger = Object.fromEntries(db('SELECT party, SUM(delta) AS t FROM ledger WHERE job_id = ? GROUP BY party', [L.id]).map((x) => [x.party, x.t]));
    log(`lost-lock job: paid slices ${JSON.stringify(paid)}, slice 1 ${JSON.stringify(fin.slices[0])}; ledger customer +${ledger.customer ?? 0}, tech net ${ledger.tech}; nodes ${n.paid} Paid / ${n.cancelled} Cancelled`);
    expect('slice 1 stayed returned+lost; the other slices paid or returned normally; slice 1 was never paid', !paid.includes(1) && fin.slices[0].state === 'returned' && fin.slices[0].lost === true && paid.length >= 1);
    expect('the ledger agrees: the customer got only what was really paid, the technician got everything else back', (ledger.customer ?? 0) === paid.length && ledger.tech === 10 - paid.length);
    expect('both nodes agree: slice 1 Cancelled (not Paid), paid slices Paid, nothing still locked', n.paid === paid.length && n.success === paid.length && n.held === 0 && n.cancelled === 10 - paid.length);
    const al = db('SELECT id, message, delivered FROM alerts WHERE id > ? ORDER BY id', [alertsBefore]);
    expect('exactly one alert was raised for it', al.length === 1 && /lock was gone/.test(al[0].message), al.map((a) => a.message).join(' // '));
    // no private link, code or secret in any alert, ever
    const secrets = db('SELECT id, tech_token, code_secret FROM jobs').flatMap((j) => [j.id, j.tech_token, j.code_secret]).concat(db('SELECT preimage, hash FROM slices').flatMap((s) => [s.preimage, s.hash]), [J.secret, L.token]);
    const allAlerts = db('SELECT message FROM alerts').map((a) => a.message);
    expect('no alert, old or new, contains a link, a job id, a token, a secret, a hash or a 6-digit code', allAlerts.every((m) => !/https?:|\/[tc]\/|\b\d{6}\b/.test(m) && !secrets.some((s) => s && m.includes(s))), `${allAlerts.length} alerts read`);
    if (alertConfigured) {
      const del = await waitFor(async () => db('SELECT delivered FROM alerts WHERE id = ?', [al[0].id])[0].delivered === 1, 'alert delivered', 30_000).catch(() => false);
      expect('the alert service accepted the alert (this does not prove a phone showed it: check the phone)', del === true);
    } else log('no alert address is configured, so the alert was recorded but not delivered');
  }

  // ═════════ 9. Per-visitor daily limit ═════════
  console.log('\n== 9. Jobs per day per visitor');
  {
    setSetting('visitor_daily_max', 2); // the real limit is 20; lowered so the check doesn't spend a real visitor's day
    const V = asTech(new Browser(PUBLIC));
    for (let i = 0; i < 2; i++) {
      const r = await newJob(V);
      if (r.status !== 201) throw new Error(`daily test job ${i} failed: ${r.status} ${r.text}`);
      const j = { tech: V, id: r.json.id, token: r.json.techToken };
      await api(V, `/api/t/${j.token}/withdraw`, {});
      await done(j, 60_000);
    }
    const third = await newJob(V);
    expect('a third job in a day (limit lowered to 2 for this test): 429 with a clear message', third.status === 429 && /limit of 2 jobs/.test(third.json.error) && /again in \d+ hours?/.test(third.json.error) && third.json.retryAfterSeconds > 23 * 3600, third.json.error);
    restoreSettings();
    expect('the real limits are what ships: 1 active, 20 a day per visitor; 8 active, 100 a day per address', db("SELECT COUNT(*) AS c FROM settings WHERE key IN ('visitor_active_max','visitor_daily_max','ip_active_max','ip_daily_max')")[0].c === 0);
  }

  // ═════════ 10. Fill the channels ═════════
  console.log('\n== 10. Fill every channel: a clear message, not an error page');
  {
    setSetting('guest_limits', 0); // so one address can fill the channels; turned back on below
    const full = [];
    const make = async () => {
      const b = asTech(new Browser(LOCAL));
      const r = await b.call('/api/jobs', { techName: TAG, customerName: 'Fill', payEvery: 'minute', window: { kind: 'relative', minutes: 15 } });
      seen.push({ role: 'tech', text: r.text });
      if (r.status === 201) full.push({ tech: b, id: r.json.id, token: r.json.techToken });
      return r;
    };
    try {
      for (let i = 0; i < 16; i += 4) await Promise.all([0, 1, 2, 3].map(() => make()));
      const st = await status();
      log(`channels: ${st.heldSlices} slices held, ${JSON.stringify(st.perChannel)}`);
      expect('16 bonds fit: 160 slices held, 80 on each channel (the live limit)', full.length === 16 && st.heldSlices === 160 && Object.values(st.perChannel).every((v) => v === 80));
      const mem = ssh('systemctl show vouch-tech vouch-cust -p MemoryCurrent --value 2>/dev/null || true').trim().split('\n').filter(Boolean).map((x) => Math.round(Number(x) / 1048576));
      log(`node memory with 160 held (MiB, tech then cust): ${mem.join(', ')}`);
      const one = await make();
      expect('the 17th is refused with a plain message (503, "Vouch is full right now"), not an error page', one.status === 503 && /full right now/.test(one.json.error), one.json.error);
      expect('the refused request locked nothing', (await status()).heldSlices === 160);
    } finally {
      for (const f of full) await api(f.tech, `/api/t/${f.token}/withdraw`, {}).catch(() => {});
      await release(full);
      await waitFor(async () => (await status()).heldSlices === 0, 'everything returned', 180_000);
      setSetting('guest_limits', 1);
    }
    const Rn = await readNode(tech), Rcn = await readNode(cust);
    expect('after returning all 16: nothing locked on either node', Rn.tlcs === 0 && Rcn.tlcs === 0 && (await status()).heldSlices === 0);
  }

  // ═════════ 11. Ports ═════════
  console.log('\n== 11. What the internet can reach');
  {
    const ip = ssh("ip -4 -o addr show scope global dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1").trim();
    const res = {};
    for (const p of [443, 80, 18227, 18327, 18400, 18228, 18328, 2019]) res[p] = await portOpen(ip, p);
    log(`from the Mac to ${ip}: ${Object.entries(res).map(([p, o]) => `${p} ${o ? 'OPEN' : 'closed'}`).join(', ')}`);
    expect('443 and 80 answer (Caddy)', res[443] && res[80]);
    expect("the nodes' RPC (18227, 18327), their peer ports (18228, 18328), the app's own port (18400) and Caddy's admin (2019) are closed to the internet", ![18227, 18327, 18400, 18228, 18328, 2019].some((p) => res[p]));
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
  const custSecrets = [J.secret, L_secret()].filter(Boolean);
  expect("over the whole run no customer secret was ever sent to a technician's browser or a stranger's", custSecrets.length === 2 && !seen.filter((r) => r.role !== 'customer').some((r) => custSecrets.some((x) => r.text.includes(x))), `${seen.filter((r) => r.role !== 'customer').length} responses searched`);
  const left = db('SELECT COUNT(*) AS c FROM jobs WHERE tech_name = ? AND (ip_hash IS NOT NULL OR visitor IS NOT NULL)', [TAG])[0].c;
  expect("this run's jobs were dropped from the per-address counts, so testing leaves no visitor limited", left === 0);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('CHECK ABORTED:', e); abort(2); });
