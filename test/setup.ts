// Every test talks to an in-memory stand-in for the two Fiber nodes (test/helpers.ts), never to real ones.
import { vi } from 'vitest';

vi.mock('../src/server/fiber.js', async (orig) => {
  const actual = await orig<typeof import('../src/server/fiber.js')>();
  const node = () => (globalThis as any).__fakeNode;
  return {
    ...actual, // keeps makeSecret, NodeDown, RpcError
    listChannels: async () => [{ outpoint: 'ch1', ready: true, techLocal: 900, techLockedOut: 0, techSpendable: 900 }],
    custSpendable: async () => new Map([['ch1', 50]]),
    lockSlice: (hash: string) => node().lockSlice(hash),
    invoiceStatus: (hash: string) => node().invoiceStatus(hash),
    paymentStatus: (hash: string) => node().paymentStatus(hash),
    settle: (hash: string) => node().settle(hash),
    cancel: (hash: string) => node().cancel(hash),
  };
});
