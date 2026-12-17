import { useState } from 'react';
import { api, fmtClock, fmtDur, usePoll } from './api';
import { Slices, TestNotice, type SliceV } from './Slices';

type CustJob = {
  viewer: 'visitor' | 'other' | 'customer'; state: string; result: string | null; techName: string; customerName?: string;
  payEvery?: string; payEveryLabel?: string; windowKind?: string; windowMinutes?: number; closesAt?: number | null; arrivedAt?: number | null;
  serverNow: number; paid?: number; returned?: number; due?: number; slices?: SliceV[]; code?: { value: string; expiresAt: number } | null;
};

const RESULT: Record<string, string> = {
  on_time: 'The technician arrived on time. Nothing was paid.',
  late: 'The technician arrived late. The payments below are yours.',
  no_show: 'The technician did not arrive in time. All 10 CKB were paid to you.',
  declined: 'This job was cancelled. Nothing was paid.',
  expired: 'This job could not start. Nothing was paid.',
};

export function Customer({ id }: { id: string }) {
  const [tick, setTick] = useState(0);
  const { data: j, error, now, reload } = usePoll<CustJob>(`/api/c/${id}`, tick);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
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
        {active ? (
          <div className="card">
            <b>Already accepted on another device.</b>
            <p className="muted">If that wasn't you, say so and this job is cancelled with nothing paid.</p>
            <button type="button" className="secondary" disabled={busy} onClick={() => void act('decline')}>This wasn't me</button>
            {err && <div className="error">{err}</div>}
          </div>
        ) : <div className="card">This job has finished.</div>}
      </main>
    );
  }

  const t = now();
  const lateMs = j.closesAt ? t - j.closesAt : 0;
  const live = j.state === 'accepted' || j.state === 'late';
  const when = j.windowKind === 'fixed' && j.closesAt ? `by ${fmtClock(j.closesAt)} today` : `within ${j.windowMinutes} minute${j.windowMinutes! > 1 ? 's' : ''} of you accepting`;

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
          <p style={{ marginTop: 14 }}>
            <button type="button" disabled={busy} onClick={() => void act('accept')}>Accept</button>{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => void act('decline')}>Decline</button>
          </p>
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

      {j.state !== 'offered' && <Slices slices={j.slices!} />}
    </main>
  );
}
