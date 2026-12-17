export type SliceV = { n: number; state: string; hash: string; lost?: boolean };

export function Slices({ slices }: { slices: SliceV[] }) {
  return (
    <>
      <div className="slices">
        {slices.map((s) => (
          <div key={s.n} className={`slice ${s.lost ? 'lost' : s.state}`} title={s.lost ? "couldn't be paid: its lock was gone" : s.state === 'paying' ? 'sending: paid once the payment is confirmed' : s.state === 'returning' ? 'returning' : s.state}>{s.n}</div>
        ))}
      </div>
      <div className="legend">Grey: locked. Red: paid to the customer. Green: returned to the technician. Yellow: moving. Striped: couldn't be paid.</div>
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
