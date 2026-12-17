import { randomBytes } from 'node:crypto';
import { blake2b } from '@noble/hashes/blake2.js';
import { config } from './config.js';

const SLICE_SHANNONS = '0x5f5e100'; // 1 test CKB
const PERSON = Buffer.from('ckb-default-hash');

export function hex(b: Uint8Array): string {
  return '0x' + Buffer.from(b).toString('hex');
}
export function unhex(s: string): Buffer {
  return Buffer.from(s.replace(/^0x/, ''), 'hex');
}
export function makeSecret(): { preimage: string; hash: string } {
  const pre = randomBytes(32);
  return { preimage: hex(pre), hash: hex(blake2b(pre, { dkLen: 32, personalization: PERSON })) };
}

/** The node couldn't be reached (down, restarting). Never treat this as an answer about money. */
export class NodeDown extends Error {}
/** The node answered with an error. */
export class RpcError extends Error {}

async function rpc<T = any>(url: string, method: string, params: unknown): Promise<T> {
  let body: any;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [params] }),
      signal: AbortSignal.timeout(15_000),
    });
    body = await res.json();
  } catch (e) {
    throw new NodeDown(`${method}: node unreachable (${(e as Error).message})`);
  }
  if (body.error) throw new RpcError(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result as T;
}
const tech = <T = any>(m: string, p: unknown = {}) => rpc<T>(config.techRpc, m, p);
const cust = <T = any>(m: string, p: unknown = {}) => rpc<T>(config.custRpc, m, p);

let custPubkey: string | undefined;
async function getCustPubkey(): Promise<string> {
  custPubkey ??= (await cust('node_info')).pubkey as string;
  return custPubkey;
}
let techPubkey: string | undefined;
async function getTechPubkey(): Promise<string> {
  techPubkey ??= (await tech('node_info')).pubkey as string;
  return techPubkey;
}

export type InvoiceStatus = 'Open' | 'Cancelled' | 'Expired' | 'Received' | 'Paid';
export type PaymentStatus = 'Created' | 'Inflight' | 'Success' | 'Failed';
const whole = (hex: string) => Number(BigInt(hex) / 100_000_000n);

/** Whole CKB. `techSpendable` is local minus locked: Fiber doesn't subtract locked funds from local_balance. */
export type ChannelInfo = { outpoint: string; ready: boolean; techLocal: number; techLockedOut: number; techSpendable: number };

/** Channels from `tech` to `cust`, with spendable funds in whole CKB. */
export async function listChannels(): Promise<ChannelInfo[]> {
  const pk = await getCustPubkey();
  const r = await tech('list_channels', {});
  return r.channels
    .filter((c: any) => c.pubkey === pk)
    .map((c: any) => ({
      outpoint: c.channel_outpoint as string,
      ready: c.state?.state_name === 'ChannelReady' && c.enabled !== false,
      techLocal: whole(c.local_balance),
      techLockedOut: whole(c.offered_tlc_balance),
      techSpendable: whole(c.local_balance) - whole(c.offered_tlc_balance),
    }));
}

/** What `cust` can send back on each channel, in whole CKB, keyed by channel outpoint. */
export async function custSpendable(): Promise<Map<string, number>> {
  const pk = await getTechPubkey();
  const r = await cust('list_channels', {});
  const out = new Map<string, number>();
  for (const c of r.channels)
    if (c.pubkey === pk) out.set(c.channel_outpoint, Math.max(0, whole(c.local_balance) - whole(c.offered_tlc_balance)));
  return out;
}

/** Create the hold invoice on `cust` and send the locked payment from `tech` over one chosen channel. */
export async function lockSlice(hash: string, channelOutpoint: string): Promise<void> {
  const pk = await getCustPubkey();
  const inv = await cust('new_invoice', {
    amount: SLICE_SHANNONS,
    currency: 'Fibt',
    payment_hash: hash,
    hash_algorithm: 'ckb_hash',
    expiry: '0x15180',
    final_expiry_delta: config.finalExpiryDeltaHex,
  });
  const route = await tech('build_router', {
    amount: SLICE_SHANNONS,
    final_tlc_expiry_delta: config.finalExpiryDeltaHex,
    hops_info: [{ pubkey: pk, channel_outpoint: channelOutpoint }],
  });
  await tech('send_payment_with_router', { invoice: inv.invoice_address, router: route.router_hops });
}

/** 'NotFound' only when the node says so. A node that can't be reached throws NodeDown instead. */
export async function invoiceStatus(hash: string): Promise<InvoiceStatus | 'NotFound'> {
  try {
    return (await cust('get_invoice', { payment_hash: hash })).status;
  } catch (e) {
    if (e instanceof RpcError && /invoice not found/i.test(e.message)) return 'NotFound';
    throw e;
  }
}
export async function invoiceDetail(hash: string): Promise<any> {
  return cust('get_invoice', { payment_hash: hash });
}
export async function paymentStatus(hash: string): Promise<PaymentStatus | 'NotFound'> {
  try {
    return (await tech('get_payment', { payment_hash: hash })).status;
  } catch (e) {
    if (e instanceof RpcError && /session not found/i.test(e.message)) return 'NotFound';
    throw e;
  }
}
export async function settle(hash: string, preimage: string): Promise<void> {
  await cust('settle_invoice', { payment_hash: hash, payment_preimage: preimage });
}
export async function cancel(hash: string): Promise<void> {
  await cust('cancel_invoice', { payment_hash: hash });
}

// ───────────────────────── refills: cust pays tech back with an ordinary payment ─────────────────────────
const toShannons = (ckb: number) => '0x' + (BigInt(ckb) * 100_000_000n).toString(16);

/** Idempotent: the same preimage always makes the same invoice, so a retry after a crash can't create a second one. */
export async function refillInvoice(preimage: string, hash: string, ckb: number): Promise<string> {
  try {
    const have = await tech('get_invoice', { payment_hash: hash });
    return have.invoice_address as string;
  } catch (e) {
    if (!(e instanceof RpcError) || !/invoice not found/i.test(e.message)) throw e;
  }
  const inv = await tech('new_invoice', { amount: toShannons(ckb), currency: 'Fibt', payment_preimage: preimage, hash_algorithm: 'ckb_hash', expiry: '0x15180' });
  return inv.invoice_address as string;
}
export async function refillPaymentStatus(hash: string): Promise<PaymentStatus | 'NotFound'> {
  try {
    return (await cust('get_payment', { payment_hash: hash })).status;
  } catch (e) {
    if (e instanceof RpcError && /session not found/i.test(e.message)) return 'NotFound';
    throw e;
  }
}
export async function refillInvoicePaid(hash: string): Promise<boolean> {
  try {
    return (await tech('get_invoice', { payment_hash: hash })).status === 'Paid';
  } catch (e) {
    if (e instanceof RpcError) return false;
    throw e;
  }
}
export async function sendRefill(invoice: string, channelOutpoint: string, ckb: number): Promise<void> {
  const pk = await getTechPubkey();
  const route = await cust('build_router', { amount: toShannons(ckb), hops_info: [{ pubkey: pk, channel_outpoint: channelOutpoint }] });
  await cust('send_payment_with_router', { invoice, router: route.router_hops });
}
