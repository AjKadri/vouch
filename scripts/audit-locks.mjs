// npm run audit:locks. With no active jobs, nothing should be held anywhere. Exits 1 if anything is.
// Counts live locked payments on both Fiber nodes, and slices the app's database still treats as unfinished.
import { startTunnel, sleep, db, rpcOn, readNode } from './lib.mjs';

const P = { app: 30400, tech: 30227, cust: 30327 };
startTunnel(P);
await sleep(2500);
try {
  const tech = await readNode(rpcOn(P.tech));
  const cust = await readNode(rpcOn(P.cust));
  const app = db("SELECT COUNT(*) AS n FROM slices WHERE state NOT IN ('paid','returned')")[0].n;
  const jobs = db("SELECT COUNT(*) AS n FROM jobs WHERE state != 'done'")[0].n;
  const refills = db("SELECT COUNT(*) AS n FROM refills WHERE state IN ('planned','sent')")[0].n;
  console.log(`tech node: ${tech.tlcs} locked payments (${tech.channels.reduce((a, c) => a + c.offered, 0)} CKB locked)`);
  console.log(`cust node: ${cust.tlcs} locked payments (${cust.channels.reduce((a, c) => a + c.received, 0)} CKB locked)`);
  console.log(`app database: ${app} unfinished slices, ${jobs} unfinished jobs, ${refills} unfinished refills`);
  const held = Math.max(tech.tlcs, cust.tlcs, app);
  console.log(`${held} held slices`);
  process.exit(held > 0 || jobs > 0 || refills > 0 ? 1 : 0);
} catch (e) {
  console.error('AUDIT FAILED TO RUN:', e.message);
  process.exit(2);
}
