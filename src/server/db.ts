import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath, { timeout: 5000 });
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  tech_token TEXT NOT NULL UNIQUE,
  tech_name TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  state TEXT NOT NULL,            -- locking, offered, accepted, late, returning, done (paused arrives in Slice 5)
  result TEXT,                    -- on_time, late, no_show, unconfirmed, declined, expired
  pay_every TEXT NOT NULL,        -- minute | 10s
  window_kind TEXT NOT NULL,      -- relative | fixed
  window_minutes INTEGER,
  closes_at INTEGER,              -- epoch ms; for relative windows set on accept
  pay_count INTEGER,              -- slices to pay once the job is returning
  channel TEXT NOT NULL,
  code_secret TEXT NOT NULL,
  cust_token_hash TEXT,
  created_at INTEGER NOT NULL,
  offered_at INTEGER,
  accepted_at INTEGER,
  arrived_at INTEGER,
  ended_at INTEGER,
  downtime_ms INTEGER NOT NULL DEFAULT 0   -- time Vouch itself was down while the technician was late; never charged
);
CREATE TABLE IF NOT EXISTS slices (
  job_id TEXT NOT NULL REFERENCES jobs(id),
  n INTEGER NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  preimage TEXT NOT NULL,         -- never leaves the server before payment; never logged
  channel TEXT NOT NULL,
  state TEXT NOT NULL,            -- locking, held, paying, paid, returning, returned
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, n)
);
-- Users' balances are entries here. Test CKB, not withdrawable.
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  party TEXT NOT NULL,            -- tech | customer
  delta INTEGER NOT NULL,         -- whole test CKB
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
);

-- Small facts the app keeps about itself (heartbeat, alert state).
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Operator overrides, read live: refill_below, refill_amount, alert_below, alert_url, offer_ttl_ms, crash_point.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Refills move test CKB from cust back to tech. Kept apart from jobs: they never touch a user's balance or a receipt.
CREATE TABLE IF NOT EXISTS refills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  amount INTEGER NOT NULL,        -- whole test CKB
  hash TEXT NOT NULL UNIQUE,
  preimage TEXT NOT NULL,
  state TEXT NOT NULL,            -- planned, sent, done, failed
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  message TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0
);
`);

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Databases created by Slice 2 lack the downtime column.
const jobColumns = (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map((c) => c.name);
if (!jobColumns.includes('downtime_ms')) db.exec('ALTER TABLE jobs ADD COLUMN downtime_ms INTEGER NOT NULL DEFAULT 0');
// Per-job offer limit, set only by the checks, so a check never changes how long anyone else's offer lasts.
if (!jobColumns.includes('offer_ttl_ms')) db.exec('ALTER TABLE jobs ADD COLUMN offer_ttl_ms INTEGER');

// Slice 4: who created a job, for the per-visitor and per-address limits. `ip_hash` is a keyed hash, never the address.
if (!jobColumns.includes('visitor')) db.exec('ALTER TABLE jobs ADD COLUMN visitor TEXT');
if (!jobColumns.includes('ip_hash')) db.exec('ALTER TABLE jobs ADD COLUMN ip_hash TEXT');
db.exec('CREATE INDEX IF NOT EXISTS jobs_visitor ON jobs (visitor, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS jobs_ip ON jobs (ip_hash, created_at)');
// A slice that was owed to the customer but whose lock was gone: recorded as returned, never as paid.
const sliceColumns = (db.prepare('PRAGMA table_info(slices)').all() as { name: string }[]).map((c) => c.name);
if (!sliceColumns.includes('lost')) db.exec('ALTER TABLE slices ADD COLUMN lost INTEGER NOT NULL DEFAULT 0');
