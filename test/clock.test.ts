import { describe, expect, it } from 'vitest';
import { INTERVAL_MS, slicesDue } from '../src/server/clock';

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
