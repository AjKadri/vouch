import { useEffect, useState } from 'react';
import { api } from './api';
import { TestNotice } from './Slices';
import { TECH_KEY } from './share';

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
      setError((err as Error).message);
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

        <label>Arrival window</label>
        <div className="row">
          <label className="opt"><input type="radio" checked={kind === 'relative'} onChange={() => setKind('relative')} /> Within</label>
          <select value={minutes} disabled={kind !== 'relative'} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: 'auto' }}>
            {[1, 15, 30, 60].map((m) => <option key={m} value={m}>{m} minute{m > 1 ? 's' : ''}</option>)}
          </select>
          <span className="muted" style={{ alignSelf: 'center' }}>of the customer accepting</span>
        </div>
        <div className="row">
          <label className="opt"><input type="radio" checked={kind === 'fixed'} onChange={() => setKind('fixed')} /> By a fixed time today</label>
          <input type="time" value={time} disabled={kind !== 'fixed'} onChange={(e) => setTime(e.target.value)} style={{ width: 'auto' }} />
        </div>

        <label>Pay the customer</label>
        <div className="row">
          <label className="opt"><input type="radio" checked={payEvery === 'minute'} onChange={() => setPayEvery('minute')} /> Every minute I'm late</label>
          <label className="opt"><input type="radio" checked={payEvery === '10s'} onChange={() => setPayEvery('10s')} /> Every 10 seconds I'm late</label>
        </div>
        <p className="muted">The bond is 10 test CKB, locked as 10 slices of 1 CKB. Whatever isn't paid comes back to you.</p>
        {error && <div className="error" role="alert">{error}</div>}
        <button type="submit" disabled={busy}>{busy ? 'Locking the bond…' : 'Lock the bond and get a link'}</button>
      </form>
    </main>
  );
}
