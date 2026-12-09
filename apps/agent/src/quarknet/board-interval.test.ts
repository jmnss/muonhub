import { describe, expect, it } from "vitest";
import { boardIntervalSeconds, ticksBetween } from "./board-interval.js";

const HZ = 25_000_000;
const d = (gpsUtc: string, ppsTime: number) => ({ gpsUtc, ppsTime });

describe("boardIntervalSeconds (scaler interval by the board's own clock)", () => {
  it("reads the real LEOPARD status lines: 60 s and 61 s", () => {
    // ST lines of 2026-11-23 (session 752aa3...): 022023 21CDF397 -> 022123 7B362297.
    expect(boardIntervalSeconds(d("022023", 0x21cdf397), d("022123", 0x7b362297), HZ)).toBe(60);
    expect(
      boardIntervalSeconds(d("022123", 0x7b362297), d("022224", (0x7b362297 + 61 * HZ) >>> 0), HZ),
    ).toBe(61);
  });

  it("crosses midnight and the 32-bit counter rollover", () => {
    expect(
      boardIntervalSeconds(d("235930", 0xffff0000), d("000030", (0xffff0000 + 60 * HZ) >>> 0), HZ),
    ).toBe(60);
  });

  it("is unknown when the clock word and the counter disagree", () => {
    expect(
      boardIntervalSeconds(d("022023", 0x21cdf397), d("022123", 0x21cdf397 + HZ), HZ),
    ).toBeNull();
    expect(boardIntervalSeconds(d("022023", 0), d("022023", 0), HZ)).toBeNull();
  });

  it("past the counter's 171.8 s period, trusts the clock word alone", () => {
    expect(boardIntervalSeconds(d("120000", 5), d("120500", 77), HZ)).toBe(300);
  });
});

describe("ticksBetween (the event counter, unwrapped with the computer's clock)", () => {
  it("counts across the 32-bit rollover and across pauses longer than its period", () => {
    expect(ticksBetween(0xfffffff0, 0x10, 1, HZ)).toBe(0x20);
    const w = (1 + 200 * HZ) % 2 ** 32;
    expect(ticksBetween(1, w, 200_000, HZ)).toBe(200 * HZ);
    // The computer's clock may be off by seconds: the board's count still decides.
    expect(ticksBetween(1, w, 203_500, HZ)).toBe(200 * HZ);
    expect(ticksBetween(1, (1 + 1000 * HZ) % 2 ** 32, 1_000_000, HZ)).toBe(1000 * HZ);
  });
});
