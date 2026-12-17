import { useEffect, useRef, useState } from 'react';

export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { retryAfter: data.retryAfterSeconds as number | undefined });
  return data as T;
}

/** Poll a URL every second. `now()` is the server's clock, so a wrong phone clock doesn't change what you see. */
export function usePoll<T extends { serverNow?: number }>(path: string, tick = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const offset = useRef(0);
  const [, force] = useState(0);
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const d = await api<T>(path);
        if (stop) return;
        if (d.serverNow) offset.current = d.serverNow - Date.now();
        setData(d);
        setError('');
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    reload.current = load;
    void load();
    const a = setInterval(load, 1000);
    const b = setInterval(() => force((x) => x + 1), 250);
    return () => { stop = true; clearInterval(a); clearInterval(b); };
  }, [path, tick]);
  return { data, error, now: () => Date.now() + offset.current, reload: () => reload.current() };
}

/** " That is today at 14:05." on this device's own clock, for a wait of a minute or more that the server is sure of. */
export function atLocalTime(retryAfter: number | undefined, from = new Date()): string {
  if (!retryAfter || retryAfter < 60) return '';
  const at = new Date(Math.ceil((from.getTime() + retryAfter * 1000) / 60_000) * 60_000); // the next whole minute, never earlier
  const day = at.toDateString() === from.toDateString() ? 'today' : 'tomorrow';
  return ` That is ${day} at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
}

export const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export function fmtDur(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
