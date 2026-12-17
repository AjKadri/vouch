// REVIEW.md finding 4: a check that aborts must end only the jobs it created, and restore only the settings it changed.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
// @ts-ignore plain JavaScript helper shared by the check scripts
import { cleanupStuck, restoreSettings } from '../scripts/lib.mjs';

function memory() {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE jobs (id TEXT, tech_name TEXT, state TEXT, created_at INTEGER, offered_at INTEGER);
          CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
  const run = (sql: string, params: unknown[] = []) => {
    const st = d.prepare(sql);
    return /^\s*select/i.test(sql) ? st.all(...(params as never[])) : (st.run(...(params as never[])), []);
  };
  const add = (id: string, name: string, state: string) => d.prepare('INSERT INTO jobs VALUES (?,?,?,?,?)').run(id, name, state, 1_000_000_000_000, 1_000_000_000_000);
  const get = (id: string) => d.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as { created_at: number; offered_at: number };
  return { run, add, get };
}

describe('cleanup after an aborted check', () => {
  it("ends the run's own accepted and offered jobs and nobody else's", () => {
    const m = memory();
    m.add('mine-accepted', 'Check ab12', 'accepted');
    m.add('mine-late', 'Check ab12', 'late');
    m.add('mine-offered', 'Check ab12', 'offered');
    m.add('real-accepted', 'Chidi', 'accepted'); // a real customer's job
    m.add('real-late', 'Chidi', 'late');
    m.add('real-offered', 'Chidi', 'offered');
    m.add('other-run', 'Check cd34', 'accepted'); // another run of a check
    cleanupStuck('Check ab12', m.run);
    expect(m.get('mine-accepted').created_at).toBeLessThan(1_000_000_000_000);
    expect(m.get('mine-late').created_at).toBeLessThan(1_000_000_000_000);
    expect(m.get('mine-offered').offered_at).toBeLessThan(1_000_000_000_000);
    for (const id of ['real-accepted', 'real-late', 'other-run']) expect(m.get(id).created_at).toBe(1_000_000_000_000);
    expect(m.get('real-offered').offered_at).toBe(1_000_000_000_000);
  });
  it('does nothing at all without a run tag', () => {
    const m = memory();
    m.add('real', 'Chidi', 'accepted');
    cleanupStuck('', m.run);
    cleanupStuck(undefined, m.run);
    expect(m.get('real').created_at).toBe(1_000_000_000_000);
  });
  it('puts back only the settings a check changed, with their old values', () => {
    const m = memory();
    m.run("INSERT INTO settings VALUES ('alert_url', 'https://ntfy.example/real')");
    restoreSettings(m.run); // nothing was touched: the operator's setting survives
    expect(m.run("SELECT value FROM settings WHERE key = 'alert_url'")).toEqual([{ value: 'https://ntfy.example/real' }]);
  });
});
