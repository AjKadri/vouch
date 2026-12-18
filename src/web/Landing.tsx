import { useEffect, useRef, useState } from 'react';
import './landing.css';
import { Slices, type SliceV } from './Slices';
import { techEnding } from './endings';
import { shareMessage } from './share';
import { ArrivalCode, ArrivalForm, LateBy, Mark, OfferTerms, StateBadge } from './views';

const REPO = 'https://github.com/AjKadri/vouch';

/** Made-up hashes for the examples. A real job shows its own. */
const HASHES = ['4be1', '9a07', 'c35d', '17f2', 'e890', '5b6c', 'd214', '08ae', '7f3b', 'a1c9'].map((h) => `0x${h}…`);
const slices = (paid: number, returned = false): SliceV[] =>
  HASHES.map((hash, i) => ({ n: i + 1, hash, state: i < paid ? 'paid' : returned ? 'returned' : 'held' }));
const WHEN = 'within 15 minutes of you accepting';
const PAY = 'every minute';
const noop = () => {};

/** One screen of the example job. `t` runs from 0 to 1 while the reader scrolls through that step. */
function Screen({ step, t }: { step: number; t: number }) {
  if (step === 0) {
    const text = shareMessage({ techName: 'Chidi', customerName: 'Mrs Okoye', windowKind: 'relative', windowMinutes: 15, closesAt: null, payEveryLabel: PAY }, 'vouch.ajkadri.dev/c/…');
    return (
      <>
        <h3>Job for Mrs Okoye</h3>
        <div className="card">
          <p><b>Send Mrs Okoye this message.</b> The bond is locked. Nothing starts until they accept.</p>
          <div className="actions"><span className="button wa">Share on WhatsApp</span></div>
          <textarea readOnly className="msg" rows={8} value={text} />
        </div>
        <Slices slices={slices(0)} paidTo="Mrs Okoye" returnedTo="you" />
      </>
    );
  }
  if (step === 1) {
    return (
      <>
        <h3>Chidi will come to you</h3>
        <div className="card">
          <OfferTerms techName="Chidi" when={WHEN} payEveryLabel={PAY} />
          <Slices slices={slices(0)} paidTo="you" returnedTo="Chidi" />
          <div className="actions"><button type="button">Accept</button><button type="button" className="secondary">Decline</button></div>
        </div>
      </>
    );
  }
  if (step === 2) {
    // The main moment: one slice pays for each full minute.
    const late = Math.min(1, t / 0.85) * 205_000;
    const paid = Math.min(3, Math.floor(late / 60_000));
    return (
      <>
        <h3>Chidi will come to you</h3>
        <div className="card"><LateBy techName="Chidi" lateMs={late} paid={paid} /></div>
        <div className="card">
          <b>The bond</b>
          <Slices slices={slices(paid)} paidTo="you" returnedTo="Chidi" />
        </div>
        <div className="card"><ArrivalCode title="Show this code to Chidi when they arrive" value="482915" secondsLeft={30 - Math.floor((late / 1000) % 30)} /></div>
      </>
    );
  }
  if (step === 3) {
    const code = '482915'.slice(0, Math.floor(Math.min(1, t / 0.45) * 6));
    const back = t > 0.55;
    return (
      <>
        <h3>Job for Mrs Okoye</h3>
        <div className="card">
          {back ? <><StateBadge done={false} /><p>{techEnding({ result: 'late', payCount: 3, acceptedAt: 1, offeredAt: 1 }, 'Mrs Okoye')}</p></> : <ArrivalForm code={code} setCode={noop} onSubmit={(e) => e.preventDefault()} busy={false} msg="" />}
        </div>
        <Slices slices={slices(3, back)} paidTo="Mrs Okoye" returnedTo="you" />
      </>
    );
  }
  return (
    <>
      <h3>Job for Mrs Okoye</h3>
      <div className="card">
        <StateBadge done />
        <p>{techEnding({ result: 'late', payCount: 3, acceptedAt: 1, offeredAt: 1 }, 'Mrs Okoye')}</p>
        <p><b>3 CKB</b> paid to Mrs Okoye · <b>7 CKB</b> returned to you</p>
      </div>
      <Slices slices={slices(3, true)} paidTo="Mrs Okoye" returnedTo="you" />
      <p><b>Lock hashes</b></p>
      {HASHES.slice(0, 6).map((h, i) => <div key={h} className="mono">{i + 1}. {h}</div>)}
      <div className="mono">…</div>
    </>
  );
}

const STEPS = [
  { title: 'The promise', text: 'Chidi, a carpenter, names a time and locks 10 test CKB behind it. Then they send Mrs Okoye the link on WhatsApp.' },
  { title: 'The customer accepts', text: "Mrs Okoye sees that the money is locked and what she'd be paid. Nothing starts until she taps Accept." },
  { title: 'The window closes', text: "Chidi isn't there. Each full minute pays Mrs Okoye 1 CKB without anyone asking, up to all 10." },
  { title: 'The code is entered', text: 'At the door, Mrs Okoye shows a 6-digit code. Chidi types it in, payments stop and the rest returns to them.' },
  { title: 'The receipt', text: "The finished job shows what was paid and what came back. Chidi's page also lists the 10 lock hashes." },
];
const WEIGHTS = [0.85, 0.85, 1.6, 0.85, 0.85]; // screen heights of scrolling per step; the third is the main moment
const TOTAL = WEIGHTS.reduce((a, b) => a + b, 0);

/** Example screens can't be clicked or tabbed into, and screen readers get the captions instead. */
function Phone({ children }: { children: React.ReactNode }) {
  return <div className="phone" inert aria-hidden="true">{children}</div>;
}

function useMedia(query: string) {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const f = () => setOn(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, [query]);
  return on;
}

function How() {
  const still = useMedia('(prefers-reduced-motion: reduce)');
  const track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ step: 0, t: 0 });
  const [scale, setScale] = useState(1);

  useEffect(() => {
    if (still) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const el = track.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      let p = Math.min(1, Math.max(0, -r.top / (r.height - innerHeight))) * TOTAL;
      let step = 0;
      while (step < WEIGHTS.length - 1 && p >= WEIGHTS[step]) p -= WEIGHTS[step++];
      setAt({ step, t: Math.round(Math.min(1, p / WEIGHTS[step]) * 100) / 100 });
      // Fit the phone to the screen: under the captions on a narrow screen, beside them on a wide one.
      setScale(Math.min(1, (innerHeight - (innerWidth <= 900 ? 206 : 60)) / 650));
    };
    const ask = () => { frame ||= requestAnimationFrame(read); };
    read();
    addEventListener('scroll', ask, { passive: true });
    addEventListener('resize', ask);
    return () => { removeEventListener('scroll', ask); removeEventListener('resize', ask); cancelAnimationFrame(frame); };
  }, [still]);

  return (
    <section className="how" id="how">
      <div className="wrap how-intro">
        <h2>How it works</h2>
        <p className="lede">One job, from promise to receipt. The names, times and hashes on these screens are an example.</p>
      </div>
      {still ? (
        <div className="wrap stills">
          {STEPS.map((s, i) => (
            <div className="still" key={s.title}>
              <div className="still-copy"><h3>{i + 1}. {s.title}</h3><p>{s.text}</p></div>
              <Phone><span className="tag">Example</span><div className="screen on"><Screen step={i} t={1} /></div></Phone>
            </div>
          ))}
        </div>
      ) : (
        <div ref={track} style={{ height: `${TOTAL * 100}svh` }}>
          <div className="pin">
            <div className="wrap">
              <div className="captions">
                {STEPS.map((s, i) => (
                  <div key={s.title} className={`caption ${i === at.step ? 'on' : ''}`}>
                    <div className="num">Step {i + 1} of 5 · Example</div>
                    <h3>{s.title}</h3>
                    <p>{s.text}</p>
                  </div>
                ))}
              </div>
              <div className="stage" style={{ '--s': scale } as React.CSSProperties}>
                <Phone>
                  <span className="tag">Example</span>
                  {STEPS.map((s, i) => (
                    <div key={s.title} className={`screen ${i === at.step ? 'on' : ''}`}>
                      <Screen step={i} t={i === at.step ? at.t : i < at.step ? 1 : 0} />
                    </div>
                  ))}
                </Phone>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function Landing() {
  return (
    <div className="lp">
      <header className="lp-head">
        <div className="wrap">
          <Mark />
          <nav>
            <a href="#how">How it works</a>
            <a href="#real">What's real</a>
            <a href={REPO}>GitHub</a>
            <a className="button secondary" href="/app">Open app</a>
          </nav>
        </div>
      </header>

      <section className="hero">
        <div className="hero-photo">
          <picture>
            <source media="(max-width: 1100px)" srcSet="/hero-phone.jpg" />
            <img src="/hero.jpg" alt="A carpenter measuring lengths of wood on a paved yard in Lagos" fetchPriority="high" />
          </picture>
        </div>
        <div className="wrap">
          <div className="hero-copy">
            <h1><span>Put money behind</span> <span>your word.</span></h1>
            <p>Lock a bond on your arrival time. If you're late, your customer is paid for the time they wait.</p>
            <div className="actions">
              <a className="button" href="/app?quick=1">Try it →</a>
              <a className="button secondary" href="#how">How it works</a>
            </div>
            <small>For carpenters, plumbers, electricians and the people who hire them. Test money, no account or wallet.</small>
          </div>
          <Phone>
            <span className="tag">Example</span>
            <h3>Chidi will come to you</h3>
            <div className="card"><LateBy techName="Chidi" lateMs={180_000} paid={3} /></div>
            <div className="card"><b>The bond</b><Slices slices={slices(3)} paidTo="you" returnedTo="Chidi" /></div>
            <p className="muted">Test money. Pays every minute after the window closes.</p>
          </Phone>
        </div>
        <span className="credit">Stock photo, Lagos</span>
      </section>

      <section className="block">
        <div className="wrap">
          <h2>Strangers don't trust a tradesperson{" "}<br />they don't know.</h2>
          <p className="lede">Anyone can say "I'll be there at 9." A new customer has to give up part of a day on your word alone, so they hire someone a friend knows.</p>
          <div className="split">
            <div>
              <p className="label">A promise today</p>
              <p className="say">"I'll be there at 9."</p>
              <p>If they're late, the customer has waited for nothing.</p>
            </div>
            <div>
              <p className="label">The same promise on Vouch</p>
              <p className="say">"I'll be there at 9."</p>
              <Slices slices={slices(0)} paidTo="the customer" returnedTo="the tradesperson" />
              <p>10 test CKB is locked before the customer says yes. If you're late, they're paid for the wait.</p>
            </div>
          </div>
          <div className="evidence">
            <div>
              <p>We asked one carpenter in Nigeria. He said people hire those they trust, that he once lost a job for being late, and that money behind his word would make it easier for strangers to hire him.</p>
              <p className="muted">One interview, translated from Yoruba. He hasn't used Vouch yet. <a href={`${REPO}/blob/main/docs/interview.md`}>Read the notes</a></p>
            </div>
            <div>
              <p>In a UK survey of 500 homeowners, 21% said a tradesperson had failed to turn up.</p>
              <p className="muted"><a href="https://www.insightdiy.co.uk/news/top-homeowner-complaints-about-tradespeople/16683.htm">Insight DIY, on a Markel Direct study</a></p>
            </div>
          </div>
        </div>
      </section>

      <How />

      <section className="block">
        <div className="wrap">
          <h2>Each bond is 10 hold invoices,{" "}<br />released one by one.</h2>
          <p className="lede">Vouch runs on Fiber, the payment channel network of CKB. A hold invoice locks a payment without handing it over: the receiver gets it only when a secret is released.</p>
          <div className="fiber-grid">
            <div><h3>Locked</h3><Slices slices={slices(0)} paidTo="the customer" returnedTo="the tradesperson" /><p>All 10 are locked before the customer can accept, 1 test CKB each.</p></div>
            <div><h3>Paid</h3><Slices slices={slices(3)} paidTo="the customer" returnedTo="the tradesperson" /><p>For each full interval late, Vouch releases one secret and that slice settles to the customer.</p></div>
            <div><h3>Returned</h3><Slices slices={slices(3, true)} paidTo="the customer" returnedTo="the tradesperson" /><p>The unused invoices are cancelled. The money comes back with no refund to ask for.</p></div>
          </div>
          <p className="facts">Two Fiber v0.10.1 nodes on CKB testnet. Every lock lasts at least 72 hours, and every job ends within 12.</p>
        </div>
      </section>

      <section className="block" id="real">
        <div className="wrap">
          <h2>What's real, and what's test-only</h2>
          <div className="truth">
            <div className="real">
              <h3>Real</h3>
              <ul>
                <li>Hold invoices, settlements and cancellations between two Fiber nodes on CKB testnet.</li>
                <li>Two people on two phones can run a whole job: the link, the arrival code and the payments.</li>
              </ul>
            </div>
            <div>
              <h3>Test-only or hosted</h3>
              <ul>
                <li>The money is testnet CKB. It has no value and can't be withdrawn.</li>
                <li>Vouch runs both nodes and holds the release secrets, so you are trusting Vouch.</li>
                <li>Balances are entries in Vouch's database, not wallets of your own.</li>
                <li>Vouch's server keeps the time.</li>
                <li>When a channel runs low, the customer node pays the tradesperson's node back.</li>
              </ul>
            </div>
            <div>
              <h3>Known limits</h3>
              <ul>
                <li>A customer can falsely say "not here" while the tradesperson is at the door. The loss stops at the bond.</li>
                <li>A tradesperson who accepts their own link first gets the code. The real customer is told not to rely on it.</li>
                <li>There is no location check.</li>
                <li>The bond is always 10 test CKB, and the site holds at most 16 bonds at once.</li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="closing">
        <div className="wrap">
          <h2>Try it with a <span style={{ whiteSpace: 'nowrap' }}>one-minute</span> window.</h2>
          <p>Make a job and open its link on a second phone or in a private window. After you accept, the first slice pays in about 70 seconds.</p>
          <div className="actions"><a className="button" href="/app?quick=1">Try it →</a></div>
        </div>
      </section>

      <footer className="foot">
        <div className="wrap">
          <span>Vouch. Built on Fiber Network for the "Show Me the Use Case" hackathon. Test money only.</span>
          <nav><a href="/app">Open app</a><a href={REPO}>GitHub</a><a href="https://www.pexels.com/photo/carpenter-working-on-construction-16368372/">Photo on Pexels</a></nav>
        </div>
      </footer>
    </div>
  );
}
