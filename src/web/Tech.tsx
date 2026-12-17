import { useEffect, useState } from 'react';
import { api, fmtClock, fmtDur, usePoll } from './api';
import { Slices, TestNotice, type SliceV } from './Slices';
import { shareMessage, whatsappUrl, TECH_KEY } from './share';

type TechJob = {
  id: string; state: string; result: string | null; techName: string; customerName: string; payEveryLabel: string; windowKind: string; windowMinutes: number | null;
  closesAt: number | null; arrivedAt: number | null; serverNow: number; paid: number; returned: number; lost: number; due: number; slices: SliceV[]; customerPath: string;
};

// No amounts here: the numbers are shown below, from the ledger.
const RESULT: Record<string, string> = {
  on_time: 'You arrived on time. The whole bond came back to you.',
  late: 'You arrived late. The customer was paid for the time they waited and the rest came back to you.',
  no_show: 'All 10 slices were due and you had not arrived, so this is a no-show.',
  declined: 'This offer was closed before anyone accepted it. Nothing was paid.',
  expired: 'This job ended before you arrived, or its bond could not be held. What was paid and what came back is shown below.',
};

export function Tech({ token }: { token: string }) {
  const { data: j, error, now, reload } = usePoll<TechJob>(`/api/t/${token}`);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  // Remember this job on this device, so the home page can lead back to it.
  useEffect(() => { try { localStorage.setItem(TECH_KEY, JSON.stringify({ token })); } catch { /* private mode: the page's own address still works */ } }, [token]);

  if (error && !j) return <main><div className="error">{error}</div></main>;
  if (!j) return <main>Loading…</main>;

  const link = `${location.origin}${j.customerPath}`;
  const text = shareMessage(j, link);
  const live = j.state === 'accepted' || j.state === 'late';
  const t = now();
  const lateMs = j.closesAt ? t - j.closesAt : 0;

  async function arrive(e: React.FormEvent) {
    e.preventDefault();
    setMsg('');
    try {
      await api(`/api/t/${token}/arrive`, { code });
      setCode('');
      reload();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }
  async function withdraw() {
    setBusy(true); setMsg('');
    try { await api(`/api/t/${token}/withdraw`, {}); reload(); }
    catch (err) { setMsg((err as Error).message); }
    setBusy(false);
  }

  return (
    <main>
      <h1>Job for {j.customerName}</h1>
      <p className="sub">Pays {j.payEveryLabel} you're late · bond 10 test CKB</p>
      <TestNotice />

      {j.state === 'offered' && (
        <div className="card">
          <b>Send {j.customerName} this link.</b> The bond is locked. Nothing starts until they accept.
          <div className="actions">
            <a className="button wa" href={whatsappUrl(text)} target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
            <button type="button" className="secondary" onClick={() => { void navigator.clipboard?.writeText(link).then(() => setCopied(true), () => setCopied(false)); }}>{copied ? 'Copied' : 'Copy link'}</button>
          </div>
          <div className="link" style={{ marginTop: 8 }}>
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Customer link" />
          </div>
          <p className="muted">Don't open this link yourself: the customer's browser is the one that sees the arrival code. The message holds only this link; you pick who gets it in WhatsApp.</p>
          <p style={{ margin: '12px 0 0' }}>
            <button type="button" className="secondary" disabled={busy} onClick={() => void withdraw()}>Take this offer back</button>
            <span className="muted"> Only until the customer accepts. The whole bond returns.</span>
          </p>
          {msg && <div className="error" role="alert">{msg}</div>}
        </div>
      )}

      {live && (
        <div className="card">
          {j.state === 'accepted' && j.closesAt && t <= j.closesAt ? (
            <>Arrive by <b>{fmtClock(j.closesAt)}</b><div className="big">{fmtDur(j.closesAt - t)}</div></>
          ) : (
            <>You're late by<div className="big">{fmtDur(lateMs)}</div>
              <span className="badge late">{Math.min(10, j.due)} of 10 slices due · {j.paid} paid</span></>
          )}
          <form onSubmit={arrive}>
            <label htmlFor="code">At the door? Enter the code on the customer's screen</label>
            <div className="link">
              <input id="code" type="text" inputMode="numeric" autoComplete="off" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} placeholder="6 digits" />
              <button type="submit" disabled={code.length !== 6}>I'm here</button>
            </div>
            {msg && <div className="error" role="alert">{msg}</div>}
          </form>
        </div>
      )}

      {(j.state === 'returning' || j.state === 'done') && (
        <div className="card">
          <span className={`badge ${j.state === 'done' ? 'done' : ''}`}>{j.state === 'done' ? 'Finished' : 'Settling'}</span>
          <p>{j.result ? RESULT[j.result] : ''}</p>
          <p><b>{j.paid}</b> CKB paid to the customer · <b>{j.returned}</b> CKB returned to you</p>
        </div>
      )}

      {j.lost > 0 && (
        <div className="warn" role="status">
          <b>{j.lost === 1 ? 'One slice' : `${j.lost} slices`} the customer was owed could not be paid.</b> The lock behind {j.lost === 1 ? 'it' : 'them'} was gone, so {j.lost === 1 ? 'it was' : 'they were'} returned to you instead and the customer was told. Vouch has been alerted and will look into it.
        </div>
      )}

      <h2>The bond</h2>
      <Slices slices={j.slices} />
      <details><summary className="muted">Lock hashes</summary>{j.slices.map((s) => <div key={s.n} className="mono">{s.n}. {s.hash}</div>)}</details>

      <p className="muted" style={{ marginTop: 24 }}>
        <b>This page's address is your private link to this job.</b> Open it on any phone to come back to this job. Anyone who has it can act as you, so don't send it to anyone.
      </p>
    </main>
  );
}
