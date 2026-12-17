import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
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
  ended_at INTEGER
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
