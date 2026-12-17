export type SliceV = { n: number; state: string; hash: string; lost?: boolean };

/** `paidTo` and `returnedTo` name the two sides as the reader knows them: "you" for whoever is reading. */
export function Slices({ slices, paidTo, returnedTo }: { slices: SliceV[]; paidTo: string; returnedTo: string }) {
  const title = (s: SliceV) =>
    s.lost ? "couldn't be paid: its lock was gone" : s.state === 'paying' ? 'sending: paid once the payment is confirmed' :
    s.state === 'paid' ? `paid to ${paidTo}` : s.state === 'returned' ? `returned to ${returnedTo}` : s.state === 'returning' ? 'returning' : 'locked';
  return (
    <>
      <div className="slices">
        {slices.map((s) => <div key={s.n} className={`slice ${s.lost ? 'lost' : s.state}`} title={title(s)}>{s.n}</div>)}
      </div>
      <div className="legend">Grey: locked. Red: paid to {paidTo}. Green: returned to {returnedTo}. Yellow: moving. Striped: couldn't be paid.</div>
    </>
  );
}

export function TestNotice() {
  return (
    <div className="notice">
      Test money. Payments between Vouch's two nodes are real Fiber testnet payments; balances shown to users are entries in Vouch's database and can't be withdrawn. Vouch runs both nodes and holds the release keys.
    </div>
  );
}
