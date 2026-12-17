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

async function rpc<T = any>(url: string, method: string, params: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [params] }),
    signal: AbortSignal.timeout(30_000),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result as T;
}
const tech = <T = any>(m: string, p: unknown = {}) => rpc<T>(config.techRpc, m, p);
const cust = <T = any>(m: string, p: unknown = {}) => rpc<T>(config.custRpc, m, p);

let custPubkey: string | undefined;
async function getCustPubkey(): Promise<string> {
  custPubkey ??= (await cust('node_info')).pubkey as string;
  return custPubkey;
}

export type InvoiceStatus = 'Open' | 'Cancelled' | 'Expired' | 'Received' | 'Paid';
export type PaymentStatus = 'Created' | 'Inflight' | 'Success' | 'Failed';

export type ChannelInfo = { outpoint: string; ready: boolean; techLocal: number; techLockedOut: number };

/** Channels from `tech` to `cust`, with spendable funds in whole CKB. */
export async function listChannels(): Promise<ChannelInfo[]> {
  const pk = await getCustPubkey();
  const r = await tech('list_channels', {});
  return r.channels
    .filter((c: any) => c.pubkey === pk)
    .map((c: any) => ({
      outpoint: c.channel_outpoint as string,
      ready: c.state?.state_name === 'ChannelReady' && c.enabled !== false,
      techLocal: Number(BigInt(c.local_balance) / 100_000_000n),
      techLockedOut: Number(BigInt(c.offered_tlc_balance) / 100_000_000n),
    }));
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

export async function invoiceStatus(hash: string): Promise<InvoiceStatus | 'Unknown'> {
  try {
    return (await cust('get_invoice', { payment_hash: hash })).status;
  } catch {
    return 'Unknown';
  }
}
export async function invoiceDetail(hash: string): Promise<any> {
  return cust('get_invoice', { payment_hash: hash });
}
export async function paymentStatus(hash: string): Promise<PaymentStatus | 'Unknown'> {
  try {
    return (await tech('get_payment', { payment_hash: hash })).status;
  } catch {
    return 'Unknown';
  }
}
export async function settle(hash: string, preimage: string): Promise<void> {
  await cust('settle_invoice', { payment_hash: hash, payment_preimage: preimage });
}
export async function cancel(hash: string): Promise<void> {
  await cust('cancel_invoice', { payment_hash: hash });
}
