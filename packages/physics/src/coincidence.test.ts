import { describe, expect, it } from "vitest";
import { accidentalRate, gateWidthSeconds } from "./coincidence.js";

describe("gateWidthSeconds", () => {
  it("converts nanoseconds to seconds (100 ns → 1e-7 s)", () => {
    expect(gateWidthSeconds(100)).toBeCloseTo(1e-7, 20);
  });

  it("rejects negative and non-finite widths", () => {
    expect(() => gateWidthSeconds(-1)).toThrow(RangeError);
    expect(() => gateWidthSeconds(Number.NaN)).toThrow(RangeError);
    expect(() => gateWidthSeconds(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("accidentalRate", () => {
  it("2·τ·R0·R1 (10/s, 10/s, 1 µs → 2e-4 /s)", () => {
    expect(accidentalRate(10, 10, 1e-6)).toBeCloseTo(2e-4, 15);
  });

  it("is zero when either rate or the window is zero", () => {
    expect(accidentalRate(0, 10, 1e-6)).toBe(0);
    expect(accidentalRate(10, 0, 1e-6)).toBe(0);
    expect(accidentalRate(10, 10, 0)).toBe(0);
  });

  it("LEOPARD: gate 100 ns, Ch0 42.3 /s, Ch1 10.5 /s → ≈ 8.9e-5 /s ≈ 0.0053 /min", () => {
    const perS = accidentalRate(42.3, 10.5, gateWidthSeconds(100));
    expect(perS).toBeCloseTo(8.883e-5, 8);
    expect(perS * 60).toBeCloseTo(0.00533, 5);
  });

  it("rejects negative and non-finite arguments", () => {
    expect(() => accidentalRate(-1, 10, 1e-6)).toThrow(RangeError);
    expect(() => accidentalRate(10, -1, 1e-6)).toThrow(RangeError);
    expect(() => accidentalRate(10, 10, -1e-6)).toThrow(RangeError);
    expect(() => accidentalRate(Number.NaN, 10, 1e-6)).toThrow(RangeError);
    expect(() => accidentalRate(10, Number.POSITIVE_INFINITY, 1e-6)).toThrow(RangeError);
    expect(() => accidentalRate(10, 10, Number.NaN)).toThrow(RangeError);
  });
});
