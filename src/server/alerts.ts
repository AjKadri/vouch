// Alerts to the owner's phone. An alert says what is wrong and never carries a private link, an arrival code or a secret.
import { db } from './db.js';
import * as settings from './settings.js';

/** Last line of defence: whatever a caller passes in, links, hashes and long token-like strings never leave the server. */
export function scrub(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, '[link removed]')
    .replace(/\/[tc]\/[\w-]+/g, '[link removed]')
    .replace(/0x[0-9a-f]{16,}/gi, '[removed]')
    .replace(/[A-Za-z0-9_-]{20,}/g, '[removed]')
    .replace(/\b\d{6}\b/g, '[removed]'); // an arrival code is 6 digits
}

/** Record an alert. Plain insert, so it can sit inside the caller's transaction. Delivery happens in `deliverAlerts`. */
export function raiseAlert(message: string) {
  db.prepare('INSERT INTO alerts (at, message) VALUES (?, ?)').run(Date.now(), scrub(message));
}

/** ntfy takes a plain POST to its topic address. The address is a secret: it lives in the settings table or ALERT_URL, never in git. */
export async function deliverAlerts() {
  const url = settings.str('alert_url') ?? process.env.ALERT_URL;
  if (!url) return;
  for (const a of db.prepare('SELECT id, message FROM alerts WHERE delivered = 0 ORDER BY id').all() as { id: number; message: string }[]) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain', Title: 'Vouch alert', Priority: 'high' }, body: a.message, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // `delivered` means the alert service accepted it and stored it under its own message id. It cannot say whether a phone
      // showed it: that last step is the phone app's. The id lets anyone check the service really holds this message.
      const remote = ((await res.json().catch(() => null)) as { id?: unknown } | null)?.id;
      db.prepare('UPDATE alerts SET delivered = 1, remote_id = ? WHERE id = ?').run(typeof remote === 'string' ? remote.slice(0, 40) : null, a.id);
      console.log(`alert ${a.id}: accepted by the alert service${typeof remote === 'string' ? ` (message id ${remote.slice(0, 40)})` : ''}`);
    } catch (e) {
      // The address is a secret, so never log the error text of the request itself, only a short reason.
      console.error(`alert ${a.id}: delivery failed (${(e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message.replace(/https?:\/\/\S+/g, '[address]')})`);
    }
  }
}
