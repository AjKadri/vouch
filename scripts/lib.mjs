// Shared helpers for the checks that drive the hosted app and the two Fiber nodes through an SSH tunnel.
import { spawn, spawnSync } from 'node:child_process';

export const HOST = process.env.VOUCH_HOST ?? 'myvps';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function startTunnel(ports, extra = []) {
  const args = ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15'];
  args.push('-L', `${ports.app}:127.0.0.1:18400`, '-L', `${ports.tech}:127.0.0.1:18227`, '-L', `${ports.cust}:127.0.0.1:18327`, ...extra, HOST);
  const t = spawn('ssh', args, { stdio: 'inherit' });
  process.on('exit', () => t.kill());
  return t;
}

/** Run a shell command on the server (as root over SSH). Returns stdout. */
export function ssh(cmd, input) {
  const r = spawnSync('ssh', [HOST, cmd], { input, encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`ssh failed (${r.status}): ${cmd}\n${r.stderr}`);
  return r.stdout;
}

const AS_VOUCH = 'runuser -u vouch -- node --disable-warning=ExperimentalWarning -';
const dbScript = (sql, params) => `
const { DatabaseSync } = require('node:sqlite');
const d = new DatabaseSync('/opt/vouch/app/data/vouch.db', { timeout: 5000 });
const st = d.prepare(${JSON.stringify(sql)});
const p = ${JSON.stringify(params)};
const out = /^\\s*select/i.test(${JSON.stringify(sql)}) ? st.all(...p) : (st.run(...p), []);
console.log(JSON.stringify(out));`;
const lastLine = (out) => JSON.parse(out.trim().split('\n').pop());

/** Run SQL against the app's database as the vouch user, so the database files keep their owner. */
export function db(sql, params = []) {
  return lastLine(ssh(AS_VOUCH, dbScript(sql, params)));
}
/** The same without freezing the caller: an SSH call takes over a second, which matters to a check that is timing things. */
export function dbAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    const p = spawn('ssh', [HOST, AS_VOUCH]);
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(lastLine(out)) : reject(new Error(`database query failed (${code}): ${err}`))));
    p.stdin.end(dbScript(sql, params));
  });
}
// Settings are global to the app. The checks change only the ones they name, remember what each held before,
// and put exactly those back, so a real operator setting (such as the alert address) is never wiped.
const touched = new Map();
export function setSetting(k, v) {
  if (!touched.has(k)) touched.set(k, db('SELECT value FROM settings WHERE key = ?', [k])[0]?.value);
  db('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [k, String(v)]);
}
export function restoreSettings(run = db) {
  for (const [k, prev] of touched) {
    if (prev === undefined) run('DELETE FROM settings WHERE key = ?', [k]);
    else run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [k, prev]);
  }
  touched.clear();
}

// The per-visitor limits would stop an operator's check, which makes many jobs from one address. A check that drives the
// app over the SSH tunnel turns them off for its run and puts back what it found. Slice 4's check leaves them ON.
let limitsWas;
export function limitsOff(run = db) {
  if (limitsWas === undefined) limitsWas = run('SELECT value FROM settings WHERE key = ?', ['guest_limits'])[0]?.value ?? null;
  run("INSERT INTO settings (key, value) VALUES ('guest_limits', '0') ON CONFLICT(key) DO UPDATE SET value = '0'");
}
export function limitsBack(run = db) {
  if (limitsWas === undefined) return;
  if (limitsWas === null) run("DELETE FROM settings WHERE key = 'guest_limits'");
  else run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['guest_limits', limitsWas]);
  limitsWas = undefined;
}

/**
 * After an aborted run: end the unfinished jobs THIS run created, and only those. Every job a check creates carries the
 * run's own name tag, so nobody else's job can match. Nothing is paid that wasn't due: the job is moved past its limit.
 */
export function cleanupStuck(tag, run = db) {
  if (!tag) return;
  run("UPDATE jobs SET created_at = created_at - 46800000 WHERE tech_name = ? AND state IN ('accepted','late','paused')", [tag]);
  run("UPDATE jobs SET offered_at = offered_at - 86400000 WHERE tech_name = ? AND state = 'offered'", [tag]);
}

export function rpcOn(port) {
  return async (method, params = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [params] }) });
    const b = await r.json();
    if (b.error) throw new Error(`${method}: ${JSON.stringify(b.error)}`);
    return b.result;
  };
}

const live = (t) => !Object.values(t.status).includes('RemoveAckConfirmed');
/** What a node says about its channels, in whole CKB, and which payment hashes it still holds. */
export async function readNode(rpc) {
  const cs = (await rpc('list_channels')).channels.sort((a, b) => a.channel_outpoint.localeCompare(b.channel_outpoint));
  const w = (h) => Number(BigInt(h) / 100_000_000n);
  return {
    ready: cs.length > 0 && cs.every((c) => c.state?.state_name === 'ChannelReady'),
    channels: cs.map((c) => ({ id: c.channel_outpoint, local: w(c.local_balance), offered: w(c.offered_tlc_balance), received: w(c.received_tlc_balance) })),
    hashes: new Set(cs.flatMap((c) => c.pending_tlcs.filter(live).map((t) => t.payment_hash))),
    tlcs: cs.reduce((a, c) => a + c.pending_tlcs.filter(live).length, 0),
  };
}

// A tiny browser with its own cookie jar.
export class Browser {
  constructor(base) { this.base = base; this.jar = {}; }
  async call(path, body) {
    const res = await fetch(`${this.base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', connection: 'close', cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, json, text };
  }
}
