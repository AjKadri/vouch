export type SliceV = { n: number; state: string; hash: string; lost?: boolean };

/** `paidTo` and `returnedTo` name the two sides as the reader knows them: "you" for whoever is reading. */
export function Slices({ slices, paidTo, returnedTo }: { slices: SliceV[]; paidTo: string; returnedTo: string }) {
  const title = (s: SliceV) =>
    s.lost ? "couldn't be paid: its lock was gone" : s.state === 'paying' ? 'sending: paid once the payment is confirmed' :
    s.state === 'paid' ? `paid to ${paidTo}` : s.state === 'returned' ? `returned to ${returnedTo}` : s.state === 'returning' ? 'returning' : 'locked';
  // Only the states on screen are explained.
  const key: [string, string, string[]][] = [
    ['held', 'Locked', ['held']],
    ['moving', 'Moving', ['paying', 'returning']],
    ['paid', `Paid to ${paidTo}`, ['paid']],
    ['returned', `Returned to ${returnedTo}`, ['returned']],
    ['lost', "Couldn't be paid", ['lost']],
  ];
  return (
    <>
      <div className="slices">
        {slices.map((s) => <div key={s.n} className={`slice ${s.lost ? 'lost' : s.state}`} title={title(s)}>{s.n}</div>)}
      </div>
      <ul className="legend">
        {key.filter(([, , states]) => slices.some((s) => states.includes(s.lost ? 'lost' : s.state))).map(([dot, label]) => <li key={dot}><i className={`dot ${dot}`} />{label}</li>)}
      </ul>
    </>
  );
}

const REST = "Payments between Vouch's two Fiber nodes are real testnet payments. Your balance is an entry in Vouch's database and can't be withdrawn.";

/** One quiet line, with the rest behind "Details". `full` shows everything: the customer reads it all before accepting. */
export function TestNotice({ full = false }: { full?: boolean }) {
  const line = "Test money only. Vouch runs both Fiber nodes and holds the release keys.";
  if (full) return <p className="testline">{line} {REST}</p>;
  return (
    <details className="testline">
      <summary>{line} <span>Details</span></summary>
      <p>{REST}</p>
    </details>
  );
}
