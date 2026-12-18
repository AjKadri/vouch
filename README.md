# Vouch

A tradesperson you've never met, such as a carpenter, plumber or electrician, locks money behind their arrival time. If they're late, you're paid for every interval you wait.

**Live:** https://vouch.ajkadri.dev (testnet money, no account, wallet or install). The app itself is at [/app](https://vouch.ajkadri.dev/app).

Built on [Fiber Network](https://github.com/nervosnetwork/fiber), CKB's payment channel network.

## How it works

1. The tradesperson creates a job. A bond of 10 test CKB is locked as 10 Fiber hold invoices of 1 CKB each.
2. The customer opens the link, sees that the money is locked, and accepts.
3. The customer's page shows a 6-digit code. The tradesperson enters it on arrival.
4. On time: every slice is cancelled and returns to the tradesperson.
5. Late: one slice is settled to the customer for each full interval (every minute, or every 10 seconds), up to all 10. The rest return.

Also:

- **"I'm here"**, once per job, if the customer won't show the code. Payments pause and the customer answers yes or not here, with at least 10 minutes after the window closes to do it. Entering the code while paused counts as yes, from the time of the tap. No answer in time ends the job and returns what was not yet due.
- **Running late:** once per job, before the window closes, the tradesperson can ask for up to 60 more minutes. The customer accepts or refuses. No lock is touched.
- **Cancel:** the customer who accepted can cancel until arrival is confirmed. What was already due stays paid.

## What is real, and what is test-only

**Real:** hold invoices, settlements and cancellations between two Fiber v0.10.1 nodes on CKB testnet.

**Test-only or hosted:**

- All money is testnet CKB. It has no value and can't be withdrawn.
- Vouch runs both nodes and holds the release secrets, so it is **not trustless**. The server is the referee and keeps the time.
- Users' balances are entries in Vouch's database, not wallets of their own.
- When the tradesperson's side of a channel runs low, the customer node pays it back with an ordinary payment.

## Known limitations

- A customer can falsely say "not here" while the tradesperson is at the door. The loss is capped at the bond.
- A tradesperson who opens and accepts their own customer link first gets the arrival code. The real customer is then told not to rely on the job.
- There is no location check.
- The bond is always 10 test CKB. The live site holds at most 16 bonds at once.
- Both nodes run on one machine. Closing a channel while slices are locked, separate machines and stablecoins are untested.

## Run it

Needs Node.js 22.13 or newer.

```bash
npm ci
```

```bash
npm test
```

The tests use in-memory stand-ins for the two nodes, so they need no Fiber setup.

To run the app:

```bash
npm run build
```

The build downloads the headline font, General Sans, from Fontshare.

```bash
node dist/server.mjs
```

It serves http://127.0.0.1:18400. To create jobs it needs two Fiber v0.10.1 testnet nodes, "tech" and "cust", with at least one funded channel between them. Node setup is not included in this repository.

| Variable | Default |
|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `18400` |
| `TECH_RPC` | `http://127.0.0.1:18227` |
| `CUST_RPC` | `http://127.0.0.1:18327` |
| `DB_PATH` | `./data/vouch.db` |
| `WEB_DIR` | `./dist/web` |

Keep the nodes' RPC ports private: whoever can reach them controls the funds.

## Code

- `src/server/` is the app: `jobs.ts` holds the job and money rules, `fiber.ts` talks to the nodes.
- `src/web/` is the React front end.
- `deploy/` has the service file and web server config used for the live site.
- `scripts/check-*.mjs` check a deployed server over SSH against its real nodes. They move testnet money and need your own server.
