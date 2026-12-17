export const config = {
  port: Number(process.env.PORT ?? 18400),
  host: process.env.HOST ?? '127.0.0.1',
  techRpc: process.env.TECH_RPC ?? 'http://127.0.0.1:18227',
  custRpc: process.env.CUST_RPC ?? 'http://127.0.0.1:18327',
  dbPath: process.env.DB_PATH ?? './data/vouch.db',
  webDir: process.env.WEB_DIR ?? './dist/web',
  // Live limit from SPIKE.md (17 Dec): 80 held slices per channel = 8 bonds per channel, 160 in total.
  maxHeldPerChannel: 80,
  // Hold invoices lock for at least 72 hours: final_expiry_delta = 259200000 ms.
  finalExpiryDeltaHex: '0xf731400',
  // Every job must be able to finish within 12 hours of locking.
  maxJobMs: 12 * 3600_000,
  tickMs: 500,
};
