// npm run alert:set. Stores the phone-alert address (an ntfy topic URL) in the app's database on the server.
// The address is a secret: anyone who has it can read and send your alerts. It is read from the environment, never from
// the command line, never printed, never written to a file in this folder and never committed.
//   VOUCH_ALERT_URL='https://ntfy.sh/your-topic' npm run alert:set
import { db } from './lib.mjs';

const url = process.env.VOUCH_ALERT_URL ?? '';
let host;
try {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.pathname.length < 4) throw new Error();
  host = u.hostname;
} catch {
  console.error('Set VOUCH_ALERT_URL to the full https address of your ntfy topic, for example https://ntfy.sh/<your-topic>.');
  process.exit(1);
}
db('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['alert_url', url]);
console.log(`alert address saved on the server (host ${host}; the topic is not shown).`);
