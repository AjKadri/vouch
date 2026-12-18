// The pieces of the job pages that the landing page's examples are built from. The app and the examples render the same code.
import { fmtDur } from './api';

export function Mark() {
  return (
    <span className="logo">
      <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#2D339B" /><path d="M8.5 16.5l5 5 10-11" fill="none" stroke="#fff" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      Vouch
    </span>
  );
}

export function AppBar() {
  return <header className="appbar"><a href="/"><Mark /></a></header>;
}

export function OfferTerms({ techName, when, payEveryLabel }: { techName: string; when: string; payEveryLabel: string }) {
  return (
    <>
      <p>{techName} promises to arrive {when}.</p>
      <p>They have locked <b>10 test CKB</b> behind that promise. If they're late, you're paid <b>1 CKB</b> {payEveryLabel} you wait, up to 10 CKB. If they're on time, the bond goes back to them.</p>
      <p className="muted">Pays {payEveryLabel}. The window starts the moment you tap Accept, and the clock starts when it closes.</p>
    </>
  );
}

export function LateBy({ techName, lateMs, paid }: { techName: string; lateMs: number; paid: number }) {
  return <>{techName} is late by<div className="big">{fmtDur(lateMs)}</div><b>{paid} CKB</b> paid to you so far.</>;
}

export function ArrivalCode({ title, value, secondsLeft }: { title: string; value: string; secondsLeft: number }) {
  return (
    <>
      <b>{title}</b>
      <div className="big code" aria-label="Arrival code">{value}</div>
      <div className="muted">Changes in {secondsLeft}s</div>
    </>
  );
}

export function ArrivalForm({ code, setCode, onSubmit, busy, msg }: { code: string; setCode: (v: string) => void; onSubmit: (e: React.FormEvent) => void; busy: boolean; msg: string }) {
  return (
    <form onSubmit={onSubmit}>
      <label htmlFor="code">At the door? Enter the code on the customer's screen</label>
      <div className="link">
        <input id="code" type="text" inputMode="numeric" autoComplete="off" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} placeholder="6 digits" />
        <button type="submit" disabled={busy || code.length !== 6}>Confirm arrival</button>
      </div>
      {msg && <div className="error" role="alert">{msg}</div>}
    </form>
  );
}

export function StateBadge({ done }: { done: boolean }) {
  return <span className={`badge ${done ? 'done' : ''}`}>{done ? 'Finished' : 'Settling'}</span>;
}

/** A read-only box as tall as its text, so no line is ever cut in half. */
export function MessageBox({ text }: { text: string }) {
  const fit = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  };
  return <textarea ref={fit} readOnly className="msg" rows={3} value={text} onFocus={(e) => e.target.select()} aria-label="The message for the customer" />;
}
