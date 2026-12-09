import { describe, expect, it } from "vitest";
import { hourlyRates, type HourlyInterval } from "./hourly.js";

const H = Date.UTC(2026, 11, 9, 3);
const iv = (startS: number, s4: number, o: Partial<HourlyInterval> = {}): HourlyInterval => ({
  startMs: H + startS * 1000,
  endMs: H + (startS + 60) * 1000 + 300,
  s: [2400, 600, 0, 0, s4],
  resetBefore: true,
  received: s4,
  boardSeconds: 60,
  ...o,
});

describe("hourlyRates (hardware counters over the board's clock, per UTC hour)", () => {
  it("sums the counts and the board's seconds of the intervals centred in each hour", () => {
    const rows = hourlyRates([iv(0, 600), iv(60, 660), iv(3590, 700), iv(3650, 500)]);
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first).toMatchObject({ hourMs: H, intervals: 2, seconds: 120, coincidences: 1260 });
    expect(first?.perMin).toBeCloseTo(630, 9);
    expect(first?.errPerMin).toBeCloseTo(Math.sqrt(1260) / 2, 9);
    expect(first?.singlesPerMin).toEqual([2400, 600, 0, 0]);
    expect(first?.coverage).toBeCloseTo(120 / 3600, 9);
    // 3590 s + 30 s is past the hour: the interval belongs to the next one.
    expect(second).toMatchObject({ hourMs: H + 3_600_000, intervals: 2, coincidences: 1200 });
  });

  it("leaves out intervals with lost events, running totals and unknown lengths, and counts them", () => {
    const rows = hourlyRates([
      iv(0, 600),
      iv(60, 600, { received: 400 }),
      iv(120, 600, { resetBefore: false }),
      iv(180, 600, { boardSeconds: undefined }),
      iv(240, 600, { received: undefined }),
    ]);
    expect(rows[0]).toMatchObject({
      intervals: 2,
      coincidences: 1200,
      lostIntervals: 1,
      uncheckedIntervals: 1,
      untimedIntervals: 1,
    });
  });

  it("an hour with only bad intervals is still listed, with no rate", () => {
    const rows = hourlyRates([iv(0, 600, { received: 1 })]);
    expect(rows[0]).toMatchObject({ intervals: 0, seconds: 0, perMin: null, lostIntervals: 1 });
  });
});
