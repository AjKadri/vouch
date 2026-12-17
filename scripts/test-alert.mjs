// npm run alert:test. Raises one harmless test alert and waits for the app to deliver it to the configured address.
import { db, sleep } from './lib.mjs';

if (!db("SELECT 1 AS x FROM settings WHERE key = 'alert_url'").length) { console.error('No alert address is set. Run npm run alert:set first.'); process.exit(1); }
const msg = 'Vouch test alert. If this reached your phone, alerts work. Nothing is wrong.';
db('INSERT INTO alerts (at, message) VALUES (?, ?)', [Date.now(), msg]);
const id = db('SELECT MAX(id) AS id FROM alerts')[0].id;
for (let i = 0; i < 30; i++) {
  await sleep(1000);
  if (db('SELECT delivered FROM alerts WHERE id = ?', [id])[0].delivered === 1) {
    console.log(`test alert ${id} was delivered after ${i + 1} s. Check your phone.`);
    process.exit(0);
  }
}
console.error(`test alert ${id} was NOT delivered within 30 s. See the app's log: journalctl -u vouch-app | grep alert`);
process.exit(1);
