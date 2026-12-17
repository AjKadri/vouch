import { useEffect, useState } from 'react';
import { api, fmtClock, fmtDur, usePoll } from './api';
import { Slices, TestNotice, type SliceV } from './Slices';
import { copyText, shareMessage, shareMode, whatsappUrl, whatsappWebUrl, TECH_KEY } from './share';

type LateReq = { status: string; askedAt: number; moveMs: number; originalClosesAt: number; newClosesAt: number | null } | null;
type TechJob = {
  id: string; state: string; result: string | null; techName: string; customerName: string; payEveryLabel: string; windowKind: string; windowMinutes: number | null;
  closesAt: number | null; arrivedAt: number | null; serverNow: number; paid: number; returned: number; lost: number; due: number; slices: SliceV[]; customerPath: string;
  pausedAt: number | null; answerBy: number | null; pauseUsed: boolean; notHereAt: number | null; lateRequest: LateReq;
};

// No amounts here: the numbers are shown below, from the ledger.
const RESULT: Record<string, string> = {
  on_time: 'You arrived on time. The whole bond came back to you.',
  late: 'You arrived late. The customer was paid for the time they waited and the rest came back to you.',
  no_show: 'All 10 slices were due and you had not arrived, so this is a no-show.',
  unconfirmed: 'You said you were there and the customer did not answer in time. What was due when you tapped "I\'m here" was paid and the rest came back to you.',
  cancelled: 'Cancelled by the customer. What had fallen due by then was paid to them and the rest came back to you.',
  declined: 'This offer was closed before anyone accepted it. Nothing was paid.',
  expired: 'This job ended before you arrived, or its bond could not be held. What was paid and what came back is shown below.',
};

export function Tech({ token }: { token: string }) {
  const { data: j, error, now, reload } = usePoll<TechJob>(`/api/t/${token}`);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState('');
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const [more, setMore] = useState(10);

  // Remember this job on this device, so the home page can lead back to it.
  useEffect(() => { try { localStorage.setItem(TECH_KEY, JSON.stringify({ token })); } catch { /* private mode: the page's own address still works */ } }, [token]);

  if (error && !j) return <main><div className="error">{error}</div></main>;
  if (!j) return <main>Loading…</main>;

  const link = `${location.origin}${j.customerPath}`;
  const text = shareMessage(j, link);
  const mode = shareMode({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, share: (navigator as { share?: unknown }).share });
  const live = j.state === 'accepted' || j.state === 'late' || j.state === 'paused';
  const t = now();
  const lateMs = j.closesAt ? t - j.closesAt : 0;
  const lr = j.lateRequest;

  function share(e: React.MouseEvent) {
    if (mode !== 'phone-menu') return; // a computer, or a phone with no share menu: the link itself does it
    e.preventDefault();
    navigator.share({ text }).catch((err: Error) => {
      if (err?.name === 'AbortError') return; // they closed the menu
      location.href = whatsappUrl(text); // the menu failed: fall back to the WhatsApp link
    });
  }
  async function copy(what: string, value: string) {
    setCopied((await copyText(value)) ? what : 'failed');
  }
  async function post(path: string, body: unknown = {}) {
    setBusy(true); setMsg('');
    try { await api(`/api/t/${token}/${path}`, body); reload(); return true; }
    catch (err) { setMsg((err as Error).message); return false; }
    finally { setBusy(false); }
  }
  async function arrive(e: React.FormEvent) {
    e.preventDefault();
    if (await post('arrive', { code })) setCode('');
  }

  return (
    <main>
      <h1>Job for {j.customerName}</h1>
      <p className="sub">Pays {j.payEveryLabel} you're late · bond 10 test CKB</p>
      <TestNotice />

      {j.state === 'offered' && (
        <div className="card">
          <b>Send {j.customerName} this message.</b> The bond is locked. Nothing starts until they accept.
          <div className="actions">
            <a className="button wa" href={mode === 'web' ? whatsappWebUrl(text) : whatsappUrl(text)} target="_blank" rel="noopener noreferrer" onClick={share}>Share on WhatsApp</a>
            <button type="button" className="secondary" onClick={() => void copy('message', text)}>{copied === 'message' ? 'Message copied' : 'Copy message'}</button>
          </div>
          <p className="muted" role="status">
            {copied === 'failed' ? 'Your browser would not copy. Press and hold the message below to copy it.' :
              mode === 'web' ? 'This opens WhatsApp Web with the message filled in: choose the customer there. If it does not open, tap Copy message and paste it into WhatsApp.' :
              'This opens your phone\'s share menu: choose WhatsApp, then the customer. If WhatsApp does not show, tap Copy message and paste it.'}
          </p>
          <textarea readOnly className="msg" value={text} rows={5} onFocus={(e) => e.target.select()} aria-label="The message for the customer" />
          <div className="link" style={{ marginTop: 8 }}>
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Customer link" />
            <button type="button" className="secondary" onClick={() => void copy('link', link)}>{copied === 'link' ? 'Copied' : 'Copy link'}</button>
          </div>
          <p className="muted">Don't open this link yourself: the customer's browser is the one that sees the arrival code. The message holds only this link; you pick who gets it.</p>
          <p style={{ margin: '12px 0 0' }}>
            <button type="button" className="secondary" disabled={busy} onClick={() => void post('withdraw')}>Take this offer back</button>
            <span className="muted"> Only until the customer accepts. The whole bond returns.</span>
          </p>
          {msg && <div className="error" role="alert">{msg}</div>}
        </div>
      )}

      {live && (
        <div className="card">
          {j.state === 'paused' ? (
            <>
              <span className="badge">Paused</span>
              <p style={{ margin: '8px 0' }}><b>You told {j.customerName} you're here.</b> Waiting for them to answer{j.answerBy ? <> · <b>{fmtDur(j.answerBy - t)}</b> left</> : null}.</p>
              <p className="muted">{j.due} of 10 slices were due when you tapped, and nothing more is paid while this is paused. If they say yes, your arrival counts from your tap. If they say you're not there, the clock runs again and the time you missed is paid. If they don't answer in time, the rest of the bond returns to you and the job ends as unconfirmed. You can still enter their code below.</p>
            </>
          ) : j.state === 'accepted' && j.closesAt && t <= j.closesAt ? (
            <>Arrive by <b>{fmtClock(j.closesAt)}</b><div className="big">{fmtDur(j.closesAt - t)}</div></>
          ) : (
            <>You're late by<div className="big">{fmtDur(lateMs)}</div>
              <span className="badge late">{Math.min(10, j.due)} of 10 slices due · {j.paid} paid</span></>
          )}
          {j.notHereAt && j.state !== 'paused' && <div className="warn" role="status"><b>{j.customerName} said you're not there.</b> The clock is running again and the time you missed has been counted. You can still confirm with their code.</div>}
          <form onSubmit={arrive}>
            <label htmlFor="code">At the door? Enter the code on the customer's screen</label>
            <div className="link">
              <input id="code" type="text" inputMode="numeric" autoComplete="off" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} placeholder="6 digits" />
              <button type="submit" disabled={busy || code.length !== 6}>Confirm arrival</button>
            </div>
            {msg && <div className="error" role="alert">{msg}</div>}
          </form>
          {j.state !== 'paused' && !j.pauseUsed && (
            <div style={{ marginTop: 14 }}>
              <b>Customer won't show the code?</b>
              <p className="muted" style={{ margin: '2px 0 8px' }}>Tap "I'm here". Payments pause at what was already due, and {j.customerName} is asked to confirm. You can do this once per job.</p>
              {sure ? (
                <div className="actions">
                  <button type="button" disabled={busy} onClick={() => void post('here').then(() => setSure(false))}>Yes, I'm at the door</button>
                  <button type="button" className="secondary" onClick={() => setSure(false)}>Not yet</button>
                </div>
              ) : <button type="button" className="secondary" onClick={() => setSure(true)}>I'm here</button>}
            </div>
          )}
        </div>
      )}

      {live && j.state !== 'paused' && (
        <div className="card">
          <b>Running late?</b>
          {!lr && j.state === 'accepted' && j.closesAt && t < j.closesAt ? (
            <>
              <p className="muted" style={{ margin: '2px 0 8px' }}>Once per job, before your window closes, you can ask {j.customerName} to move your arrival time later. If they accept, only the time moves: the bond is the same. If they refuse or don't answer, your original time stands.</p>
              <div className="link">
                <select value={more} onChange={(e) => setMore(Number(e.target.value))} aria-label="How much more time">
                  {[5, 10, 15, 30, 60].map((m) => <option key={m} value={m}>{m} more minutes</option>)}
                </select>
                <button type="button" disabled={busy} onClick={() => void post('late', { minutes: more })}>Ask for more time</button>
              </div>
              <p className="muted">That would make your time {fmtClock(j.closesAt + more * 60_000)}.</p>
            </>
          ) : lr?.status === 'pending' ? (
            <p>Asked for <b>{Math.round(lr.moveMs / 60_000)} more minutes</b>: {fmtClock(lr.originalClosesAt)} → <b>{fmtClock(lr.newClosesAt!)}</b>. Waiting for {j.customerName}. If they don't answer before {fmtClock(lr.originalClosesAt)}, your original time stands.</p>
          ) : lr?.status === 'accepted' ? (
            <p><b>{j.customerName} accepted.</b> Your new time is <b>{fmtClock(lr.newClosesAt!)}</b> (it was {fmtClock(lr.originalClosesAt)}). You can't ask again.</p>
          ) : lr ? (
            <p>{lr.status === 'refused' ? `${j.customerName} said no.` : 'They did not answer in time.'} Your original time, <b>{fmtClock(lr.originalClosesAt)}</b>, stands. You can't ask again.</p>
          ) : <p className="muted">The window has closed, so it is too late to ask.</p>}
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
        <b>Known limitation:</b> a customer can falsely say "not here" while you are at the door. The clock then runs again. The most you can lose that way is the bond: 10 slices.
      </p>
      <p className="muted">
        <b>This page's address is your private link to this job.</b> Open it on any phone to come back to this job. Anyone who has it can act as you, so don't send it to anyone.
      </p>
    </main>
  );
}
