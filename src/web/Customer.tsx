import { useEffect, useState } from 'react';
import { api, fmtClock, fmtDur, usePoll } from './api';
import { Slices, TestNotice, type SliceV } from './Slices';
import { custKey } from './share';

type CustJob = {
  viewer: 'visitor' | 'other' | 'customer'; state: string; result: string | null; techName: string; customerName?: string;
  payEvery?: string; payEveryLabel?: string; windowKind?: string; windowMinutes?: number; closesAt?: number | null; arrivedAt?: number | null;
  serverNow: number; paid?: number; returned?: number; lost?: number; due?: number; slices?: SliceV[]; code?: { value: string; expiresAt: number } | null;
  privatePath?: string;
};

// No amounts here: what you received is shown below, from the ledger.
const RESULT: Record<string, string> = {
  on_time: 'The technician arrived on time. Nothing was paid.',
  late: 'The technician arrived late. The payments below are yours.',
  no_show: 'The technician did not arrive in time and every slice fell due.',
  declined: 'This job was cancelled before it started. Nothing was paid.',
  expired: 'This job ended before the technician arrived. What was paid and what came back is shown below.',
};

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

export function Customer({ id }: { id: string }) {
  const [tick, setTick] = useState(0);
  const { data: j, error, now, reload } = usePoll<CustJob>(`/api/c/${id}`, tick);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const [claimMsg, setClaimMsg] = useState('');

  // Coming back as the customer: from the private link (its secret is after the # and never sent anywhere until now), or from
  // the copy this browser saved. Either hands the secret to the server, which sets the cookie if it is the right one.
  useEffect(() => {
    const fromLink = decodeURIComponent(location.hash.slice(1));
    const secret = fromLink || store.get(custKey(id));
    if (!secret) return;
    if (fromLink) history.replaceState(null, '', location.pathname);
    api(`/api/c/${id}/claim`, { secret })
      .then(() => { store.set(custKey(id), secret); setTick((x) => x + 1); })
      .catch((e: Error) => { if (fromLink) setClaimMsg(e.message); });
  }, [id]);

  // Keep a copy of the secret on this device, so a cleared cookie doesn't lock the customer out of their own job.
  useEffect(() => {
    const secret = j?.privatePath?.split('#')[1];
    if (secret) store.set(custKey(id), secret);
  }, [id, j?.privatePath]);

  if (error && !j) return <main><div className="error">{error}</div></main>;
  if (!j) return <main>Loading…</main>;

  async function act(path: string) {
    setBusy(true); setErr('');
    try { await api(`/api/c/${id}/${path}`, {}); setTick((x) => x + 1); reload(); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }

  if (j.viewer === 'other') {
    const active = j.state === 'accepted_elsewhere';
    return (
      <main>
        <h1>{j.techName}</h1>
        {claimMsg && <div className="error" role="alert">{claimMsg}</div>}
        {active ? (
          <div className="card">
            <b>This job was already accepted on another device.</b>
            <p className="muted">If that wasn't you, don't rely on it. Ask for a new link.</p>
          </div>
        ) : <div className="card">This job has finished.</div>}
      </main>
    );
  }

  const t = now();
  const lateMs = j.closesAt ? t - j.closesAt : 0;
  const live = j.state === 'accepted' || j.state === 'late';
  const when = j.windowKind === 'fixed' && j.closesAt ? `by ${fmtClock(j.closesAt)} today` : `within ${j.windowMinutes} minute${j.windowMinutes! > 1 ? 's' : ''} of you accepting`;
  const privateLink = j.privatePath ? `${location.origin}${j.privatePath}` : '';

  return (
    <main>
      <h1>{j.techName} will come to you</h1>
      <TestNotice />

      {j.state === 'offered' && (
        <div className="card">
          <p><b>{j.techName}</b> promises to arrive <b>{when}</b>.</p>
          <p>They have locked <b>10 test CKB</b> behind that promise. If they're late, you're paid <b>1 CKB {j.payEveryLabel}</b> you wait, up to 10 CKB. If they're on time, you get nothing and they keep it all.</p>
          <p className="muted"><b>Pays {j.payEveryLabel}.</b> The clock starts when the window closes.</p>
          <p>Locked now: <b>{j.slices!.length} of 10</b> slices.</p>
          <Slices slices={j.slices!} />
          <details><summary className="muted">Lock hashes, for checking</summary>{j.slices!.map((s) => <div key={s.n} className="mono">{s.n}. {s.hash}</div>)}</details>
          <p className="muted">Opening this page doesn't accept anything. Nothing starts until you tap Accept.</p>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void act('accept')}>Accept</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void act('decline')}>Decline</button>
          </div>
          {err && <div className="error" role="alert">{err}</div>}
        </div>
      )}

      {live && (
        <div className="card">
          {j.state === 'accepted' && j.closesAt && t <= j.closesAt ? (
            <>Arrival promised by <b>{fmtClock(j.closesAt)}</b><div className="big">{fmtDur(j.closesAt - t)}</div></>
          ) : (
            <>Late by<div className="big">{fmtDur(lateMs)}</div>You've been paid <b>{j.paid} CKB</b>.</>
          )}
          <p className="muted">Pays {j.payEveryLabel} after the window closes.</p>
          {j.code && (
            <>
              <b>Show this code to the technician when they arrive</b>
              <div className="big code" aria-label="Arrival code">{j.code.value}</div>
              <div className="muted">Changes in {Math.max(0, Math.ceil((j.code.expiresAt - t) / 1000))}s</div>
            </>
          )}
        </div>
      )}

      {(j.state === 'returning' || j.state === 'done') && (
        <div className="card">
          <span className={`badge ${j.state === 'done' ? 'done' : ''}`}>{j.state === 'done' ? 'Finished' : 'Settling'}</span>
          <p>{j.result ? RESULT[j.result] : ''}</p>
          <p>You received <b>{j.paid} CKB</b>.</p>
        </div>
      )}

      {(j.lost ?? 0) > 0 && (
        <div className="warn" role="status">
          <b>{j.lost === 1 ? 'One slice' : `${j.lost} slices`} you were owed could not be paid.</b> The lock behind {j.lost === 1 ? 'it' : 'them'} was gone, so {j.lost === 1 ? 'it was' : 'they were'} not paid to you and went back to the technician. Vouch has been alerted. You received <b>{j.paid} CKB</b>.
        </div>
      )}

      {j.state !== 'offered' && <Slices slices={j.slices!} />}

      {privateLink && (
        <div className="card">
          <b>Your private link</b>
          <p className="muted">Switching phones, or this page opened inside WhatsApp? Open this link on the other phone or browser to get back to this same job. It holds the arrival code, so keep it to yourself and never send it to the technician.</p>
          <div className="link">
            <input readOnly value={privateLink} onFocus={(e) => e.target.select()} aria-label="Your private link" />
            <button type="button" className="secondary" onClick={() => { void navigator.clipboard?.writeText(privateLink).then(() => setCopied(true), () => setCopied(false)); }}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
        </div>
      )}
    </main>
  );
}
