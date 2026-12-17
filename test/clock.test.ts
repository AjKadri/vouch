import { describe, expect, it } from 'vitest';
import { INTERVAL_MS, downtimeCharge, slicesDue } from '../src/server/clock';

const mmss = (s: string) => {
  const [m, sec] = s.split(':').map(Number);
  return (m * 60 + sec) * 1000;
};

// The table from SLICES.md, worked out by hand: [arrival after window closes, every minute, every 10 seconds]
const TABLE: [string, number, number][] = [
  ['0:00', 0, 0],
  ['0:09', 0, 0],
  ['0:10', 0, 1],
  ['0:59', 0, 5],
  ['1:00', 1, 6],
  ['1:40', 1, 10],
  ['4:59', 4, 10],
  ['10:00', 10, 10],
  ['45:00', 10, 10],
];

describe('clock', () => {
  for (const [arrival, perMinute, perTen] of TABLE) {
    it(`arrival ${arrival} late pays ${perMinute} (minute) and ${perTen} (10 seconds)`, () => {
      expect(slicesDue(mmss(arrival), INTERVAL_MS.minute)).toBe(perMinute);
      expect(slicesDue(mmss(arrival), INTERVAL_MS['10s'])).toBe(perTen);
    });
  }
  it('early arrival (negative lateness) pays nothing', () => {
    expect(slicesDue(-5000, INTERVAL_MS.minute)).toBe(0);
  });
});

describe('downtime is never charged', () => {
  const close = 1_000_000;
  it('down entirely before the window closes: nothing charged', () => expect(downtimeCharge(close - 200_000, close - 100_000, close)).toBe(0));
  it('down across the close: only the part after it', () => expect(downtimeCharge(close - 30_000, close + 90_000, close)).toBe(90_000));
  it('down entirely while late: all of it', () => expect(downtimeCharge(close + 10_000, close + 130_000, close)).toBe(120_000));
  it('a technician 10 s late, then 120 s of downtime, is still 10 s late', () => {
    const shifted = close + downtimeCharge(close + 10_000, close + 130_000, close);
    expect(slicesDue(close + 130_000 - shifted, INTERVAL_MS.minute)).toBe(0);
    expect(slicesDue(close + 130_000 - shifted, INTERVAL_MS['10s'])).toBe(1);
  });
});
