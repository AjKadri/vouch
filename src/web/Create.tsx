import { useEffect, useState } from 'react';
import { api, atLocalTime } from './api';
import { TestNotice } from './Slices';
import { TECH_KEY, WINDOW_CHOICES } from './share';

export function Create() {
  const [techName, setTechName] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [kind, setKind] = useState<'relative' | 'fixed'>('relative');
  const [minutes, setMinutes] = useState(15);
  const [time, setTime] = useState('');
  const [payEvery, setPayEvery] = useState<'minute' | '10s'>('minute');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<{ token: string; customerName: string } | null>(null);

  // A job still in progress on this device: lead the technician back to it instead of leaving them to start another.
  useEffect(() => {
    let token = '';
    try { token = JSON.parse(localStorage.getItem(TECH_KEY) ?? '{}').token ?? ''; } catch { /* nothing saved */ }
    if (!token) return;
    api<{ state: string; customerName: string }>(`/api/t/${token}`)
      .then((r) => { if (r.state !== 'done') setOpen({ token, customerName: r.customerName }); })
      .catch(() => {});
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    let window: unknown;
    if (kind === 'relative') window = { kind, minutes };
    else {
      if (!time) return setError('Choose a time.');
      const [h, m] = time.split(':').map(Number);
      const d = new Date();
      d.setHours(h, m, 0, 0);
      window = { kind, at: d.getTime() };
    }
    setBusy(true);
    try {
      const r = await api<{ id: string; techToken: string }>('/api/jobs', { techName, customerName, window, payEvery });
      try { localStorage.setItem(TECH_KEY, JSON.stringify({ token: r.techToken })); } catch { /* private mode */ }
      location.href = `/t/${r.techToken}`;
    } catch (err) {
      setError((err as Error).message + atLocalTime((err as { retryAfter?: number }).retryAfter));
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Vouch</h1>
      <p className="sub">Lock money behind your arrival time. If you're late, the customer is paid for every interval they wait.</p>
      <TestNotice />
      {open && <div className="card"><b>You have a job in progress</b> for {open.customerName}. <a href={`/t/${open.token}`}>Open it</a></div>}
      <form className="card" onSubmit={submit}>
        <label htmlFor="tn">Your name</label>
        <input id="tn" type="text" value={techName} onChange={(e) => setTechName(e.target.value)} placeholder="Chidi" maxLength={60} required />
        <label htmlFor="cn">Customer's name</label>
        <input id="cn" type="text" value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Mrs Okoye" maxLength={60} required />

        <fieldset className="choices">
          <legend>Arrival window</legend>
          {WINDOW_CHOICES.map((c) => (
            <label key={c.minutes} className="choice">
              <input type="radio" name="window" checked={kind === 'relative' && minutes === c.minutes} onChange={() => { setKind('relative'); setMinutes(c.minutes); }} />
              <span><b>{c.label}</b>{c.hint && <small>{c.hint}</small>}</span>
            </label>
          ))}
          <label className="choice">
            <input type="radio" name="window" checked={kind === 'fixed'} onChange={() => setKind('fixed')} />
            <span><b>By a fixed time today</b> <input type="time" aria-label="Arrival time" value={time} disabled={kind !== 'fixed'} onChange={(e) => setTime(e.target.value)} style={{ width: 'auto', marginLeft: 6 }} /></span>
          </label>
          <p className="muted" style={{ margin: '4px 0 0' }}>A window of minutes starts when the customer taps Accept.</p>
        </fieldset>

        <fieldset className="choices">
          <legend>Pay the customer</legend>
          <label className="choice">
            <input type="radio" name="pay" checked={payEvery === 'minute'} onChange={() => setPayEvery('minute')} />
            <span><b>Every minute I'm late</b></span>
          </label>
          <label className="choice">
            <input type="radio" name="pay" checked={payEvery === '10s'} onChange={() => setPayEvery('10s')} />
            <span><b>Every 10 seconds I'm late</b><small>Quick to see in action.</small></span>
          </label>
        </fieldset>
        <p className="muted">The bond is 10 test CKB, locked as 10 slices of 1 CKB. Whatever isn't paid comes back to you.</p>
        {error && <div className="error" role="alert">{error}</div>}
        <button type="submit" disabled={busy}>{busy ? 'Locking the bond…' : 'Lock the bond and get a link'}</button>
      </form>
    </main>
  );
}
