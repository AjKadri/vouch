import { useEffect, useState } from 'react';
import { api, fmtClock, fmtDur, usePoll } from './api';
import { Slices, TestNotice, type SliceV } from './Slices';
import { custKey } from './share';
import { closedUnaccepted, customerEnding, customerHeading, type Ending } from './endings';

type CustJob = Ending & {
  viewer: 'visitor' | 'other' | 'customer'; state: string; techName: string; customerName?: string;
  payEvery?: string; payEveryLabel?: string; windowKind?: string; windowMinutes?: number; closesAt?: number | null; arrivedAt?: number | null;
  serverNow: number; paid?: number; returned?: number; lost?: number; due?: number; slices?: SliceV[]; code?: { value: string; expiresAt: number } | null;
  privatePath?: string;
  answerAfterCloseMs?: number;
  pausedAt?: number | null; answerBy?: number | null; notHereAt?: number | null;
  cancelNow?: { stayPaid: number; returned: number } | null;
  lateRequest?: { status: string; moveMs: number; originalClosesAt: number; newClosesAt: number | null } | null;
};

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/** The customer's private link stays out of sight until asked for, so it isn't copied into a chat by reflex. */
export function PrivateLink({ link, techName, startOpen = false }: { link: string; techName: string; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  if (!open) return <p><button type="button" className="linklike" onClick={() => setOpen(true)}>Switching phones?</button></p>;
  return (
    <div className="card">
      <b>Your private link</b>
      <p className="muted">Switching phones, or this page opened inside WhatsApp? Open this link on your other phone or browser to get back to this same job. It holds the arrival code, so keep it to yourself and never send it to {techName}. It stops working when the job ends.</p>
      <p><b>Never open this on the tradesperson's phone.</b></p>
      <div className="link">
        <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Your private link" />
      </div>
    </div>
  );
}

export function Customer({ id }: { id: string }) {
  const [tick, setTick] = useState(0);
  const { data: j, error, now, reload } = usePoll<CustJob>(`/api/c/${id}`, tick);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [claimMsg, setClaimMsg] = useState('');
  const [asking, setAsking] = useState(false); // the cancel screen is open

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

  async function act(path: string, body: unknown = {}) {
    setBusy(true); setErr('');
    try { await api(`/api/c/${id}/${path}`, body); setTick((x) => x + 1); reload(); return true; }
    catch (e) { setErr((e as Error).message); return false; }
    finally { setBusy(false); }
  }

  if (j.viewer === 'other') {
    const active = j.state === 'accepted_elsewhere';
    const closed = !active && closedUnaccepted(j);
    return (
      <main>
        <h1>{active ? j.techName : closed ? customerHeading(true, j, j.techName) : 'This job is over'}</h1>
        {claimMsg && <div className="error" role="alert">{claimMsg}</div>}
        {active ? (
          <div className="card">
            <b>This job was already accepted on another device.</b>
            <p className="muted">If that wasn't you, don't rely on it. Ask for a new link.</p>
          </div>
        ) : closed ? <div className="card">{customerEnding(j, j.techName)}</div>
          : <div className="card">This job was accepted on another device, and it has ended.</div>}
      </main>
    );
  }
  const over = j.state === 'returning' || j.state === 'done';

  const t = now();
  const lateMs = j.closesAt ? t - j.closesAt : 0;
  const live = j.state === 'accepted' || j.state === 'late' || j.state === 'paused';
  const lr = j.lateRequest;
  const when = j.windowKind === 'fixed' && j.closesAt ? `by ${fmtClock(j.closesAt)} today` : `within ${j.windowMinutes} minute${j.windowMinutes! > 1 ? 's' : ''} of you accepting`;
  const privateLink = j.privatePath ? `${location.origin}${j.privatePath}` : '';

  return (
    <main>
      <h1>{customerHeading(over, j, j.techName)}</h1>
      <TestNotice />

      {j.state === 'offered' && (
        <div className="card">
          <p><b>{j.techName}</b> promises to arrive <b>{when}</b>.</p>
          <p>They have locked <b>10 test CKB</b> behind that promise. If they're late, you're paid <b>1 CKB {j.payEveryLabel}</b> you wait, up to 10 CKB. If they're on time, you get nothing and they keep it all.</p>
          <p className="muted"><b>Pays {j.payEveryLabel}.</b> The window starts the moment you tap Accept, and the clock starts when it closes.</p>
          <p>Locked now: <b>{j.slices!.length} of 10</b> slices.</p>
          <Slices slices={j.slices!} paidTo="you" returnedTo={j.techName} />
          <details><summary className="muted">Lock hashes, for checking</summary>{j.slices!.map((s) => <div key={s.n} className="mono">{s.n}. {s.hash}</div>)}</details>
          <p>If {j.techName} taps "I'm here", you'll have at least <b>{Math.round(j.answerAfterCloseMs! / 60_000)} minutes after the arrival window closes</b> to answer.</p>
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
          {j.state === 'paused' ? (
            <>
              <span className="badge">Paused</span>
              <p style={{ margin: '8px 0' }}><b>Is {j.techName} at your door right now?</b></p>
              <div className="actions">
                <button type="button" disabled={busy} onClick={() => void act('confirm', { answer: 'yes' })}>Yes, they're here</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void act('confirm', { answer: 'not_here' })}>No, they're not here</button>
              </div>
              <p className="muted">Nothing more is paid while you decide. You have {j.answerBy ? fmtDur(j.answerBy - t) : '…'} to answer. "Yes" counts their arrival from when they tapped. "Not here" starts the clock again and pays the time you waited. If you don't answer, the rest of the bond goes back to them. Please answer honestly: saying "not here" while they are at your door is unfair to them.</p>
              {err && <div className="error" role="alert">{err}</div>}
            </>
          ) : j.state === 'accepted' && j.closesAt && t <= j.closesAt ? (
            <>Arrival promised by <b>{fmtClock(j.closesAt)}</b><div className="big">{fmtDur(j.closesAt - t)}</div></>
          ) : (
            <>{j.techName} is late by<div className="big">{fmtDur(lateMs)}</div><b>{j.paid} CKB</b> paid to you so far.</>
          )}
          <p className="muted">Pays {j.payEveryLabel} after the window closes.</p>
          {j.code && (
            <>
              <b>{j.state === 'paused' ? `Showing this code now counts as 'yes, they're here' since ${fmtClock(j.pausedAt!)}. If they arrived later, tap 'No, they're not here' first.` : `Show this code to ${j.techName} when they arrive`}</b>
              <div className="big code" aria-label="Arrival code">{j.code.value}</div>
              <div className="muted">Changes in {Math.max(0, Math.ceil((j.code.expiresAt - t) / 1000))}s</div>
            </>
          )}
        </div>
      )}

      {live && lr?.status === 'pending' && j.state === 'accepted' && (
        <div className="card">
          <b>{j.techName} is running late and asks for {Math.round(lr.moveMs / 60_000)} more minutes.</b>
          <p style={{ margin: '6px 0' }}>Arrive by <b>{fmtClock(lr.newClosesAt!)}</b> instead of <b>{fmtClock(lr.originalClosesAt)}</b>. Only the time moves: the bond, the 10 slices and the pay setting stay the same. Answer before {fmtClock(lr.originalClosesAt)}, or the original time stands.</p>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void act('late', { accept: true })}>Accept the new time</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void act('late', { accept: false })}>Keep the original time</button>
          </div>
          {err && <div className="error" role="alert">{err}</div>}
        </div>
      )}
      {live && lr?.status === 'accepted' && <div className="notice">New arrival time: <b>{fmtClock(lr.newClosesAt!)}</b> (it was {fmtClock(lr.originalClosesAt)}).</div>}

      {(j.state === 'returning' || j.state === 'done') && (
        <div className="card">
          <span className={`badge ${j.state === 'done' ? 'done' : ''}`}>{j.state === 'done' ? 'Finished' : 'Settling'}</span>
          <p>{customerEnding(j, j.techName)}</p>
          {j.acceptedAt && <p><b>{j.paid} CKB</b> paid to you · <b>{j.returned} CKB</b> returned to {j.techName}</p>}
        </div>
      )}

      {(j.lost ?? 0) > 0 && (
        <div className="warn" role="status">
          <b>{j.lost === 1 ? 'One slice' : `${j.lost} slices`} you were owed could not be paid.</b> The lock behind {j.lost === 1 ? 'it' : 'them'} was gone, so {j.lost === 1 ? 'it was' : 'they were'} not paid to you and went back to {j.techName}. Vouch has been alerted. <b>{j.paid} CKB</b> paid to you.
        </div>
      )}

      {j.state !== 'offered' && <Slices slices={j.slices!} paidTo="you" returnedTo={j.techName} />}

      {live && j.cancelNow && (
        <div className="card">
          {!asking ? (
            <>
              <b>Changed your mind?</b>
              <p className="muted" style={{ margin: '2px 0 8px' }}>You can cancel until {j.techName}'s arrival is confirmed.</p>
              <button type="button" className="secondary" onClick={() => { setAsking(true); setErr(''); }}>Cancel this job</button>
            </>
          ) : (
            <>
              <b>Cancel this job?</b>
              <p style={{ margin: '6px 0' }}>If you cancel now, <b>{j.cancelNow.stayPaid} CKB stay paid to you</b> and <b>{j.cancelNow.returned} CKB return to {j.techName}</b>.{j.state === 'paused' ? ' The time since they tapped "I\'m here" is not charged.' : ''}</p>
              <p className="muted">This is counted when you confirm, so a payment that falls due before then stays paid too. You can only do this once.</p>
              <div className="actions">
                <button type="button" disabled={busy} onClick={() => void act('cancel').then((ok) => ok && setAsking(false))}>Yes, cancel the job</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(false)}>Keep the job</button>
              </div>
              {err && <div className="error" role="alert">{err}</div>}
            </>
          )}
        </div>
      )}

      {live && <p className="muted"><b>Known limitation:</b> if you say "not here" while {j.techName} is really at your door, the clock starts again and they can lose up to the whole 10 CKB bond. Please answer honestly.</p>}

      {privateLink && <PrivateLink link={privateLink} techName={j.techName} />}
    </main>
  );
}
