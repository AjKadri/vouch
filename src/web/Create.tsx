import { useEffect, useState } from 'react';
import { api, atLocalTime } from './api';
import { TestNotice } from './Slices';
import { TECH_KEY, TECH_NAME_KEY, WINDOW_CHOICES } from './share';

export function Create() {
  // Filled in from the last job on this device, so "Create a new job" doesn't ask for it again.
  const [techName, setTechName] = useState(() => { try { return localStorage.getItem(TECH_NAME_KEY) ?? ''; } catch { return ''; } });
  const [customerName, setCustomerName] = useState('');
  // The landing page's "Try it" opens the form with quick settings already chosen.
  const quick = new URLSearchParams(location.search).has('quick');
  const [kind, setKind] = useState<'relative' | 'fixed'>('relative');
  const [minutes, setMinutes] = useState(quick ? 1 : 15);
  const [time, setTime] = useState('');
  const [payEvery, setPayEvery] = useState<'minute' | '10s'>(quick ? '10s' : 'minute');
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
      <h1>New job</h1>
      <p className="sub">Lock money behind your arrival time. If you're late, the customer is paid for every interval they wait.</p>
      <TestNotice />
      {quick && <p className="muted">Quick settings are on: a 1 minute window that pays every 10 seconds. Change them below if you like.</p>}
      {open && <div className="card"><b>You have a job in progress</b> for {open.customerName}. <a href={`/t/${open.token}`}>Open it</a></div>}
      <form className="card" onSubmit={submit}>
        <label htmlFor="tn">Your name</label>
        <input id="tn" type="text" value={techName} onChange={(e) => setTechName(e.target.value)} placeholder="Chidi" maxLength={60} required />
        <label htmlFor="cn">Customer's name</label>
        <input id="cn" type="text" value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Mrs Okoye" maxLength={60} required />

        <label htmlFor="win">Arrival window</label>
        <div className="row">
          <label className="opt"><input type="radio" checked={kind === 'relative'} onChange={() => setKind('relative')} /> Within</label>
          <select id="win" value={minutes} disabled={kind !== 'relative'} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: 'auto' }}>
            {WINDOW_CHOICES.map((c) => <option key={c.minutes} value={c.minutes}>{c.label}</option>)}
          </select>
          <span className="muted" style={{ alignSelf: 'center' }}>of the customer accepting</span>
        </div>
        <div className="row">
          <label className="opt"><input type="radio" checked={kind === 'fixed'} onChange={() => setKind('fixed')} /> By a fixed time today</label>
          <input type="time" aria-label="Arrival time" value={time} disabled={kind !== 'fixed'} onChange={(e) => setTime(e.target.value)} style={{ width: 'auto' }} />
        </div>

        <label htmlFor="pay">Pay the customer</label>
        <select id="pay" value={payEvery} onChange={(e) => setPayEvery(e.target.value as 'minute' | '10s')}>
          <option value="minute">Every minute I'm late</option>
          <option value="10s">Every 10 seconds I'm late</option>
        </select>
        <p style={{ margin: '4px 0 0' }}>
          <button type="button" className="linklike" onClick={() => { setKind('relative'); setMinutes(1); setPayEvery('10s'); }}>Just trying it? Use quick settings</button>
        </p>
        <p className="muted">The bond is 10 test CKB, locked as 10 slices of 1 CKB. Whatever isn't paid comes back to you.</p>
        {error && <div className="error" role="alert">{error}</div>}
        <button type="submit" disabled={busy}>{busy ? 'Locking the bond…' : 'Lock the bond and get a link'}</button>
      </form>
    </main>
  );
}
