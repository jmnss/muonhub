import { describe, expect, it } from "vitest";
import type { PlateauPoint } from "./plateau.js";
import { suggestThreshold } from "./threshold.js";

/** A threshold-scan point built from per-minute rates (counts = rate x seconds / 60). */
function pt(x: number, seconds: number, singlesPerMin: number, coincPerMin: number): PlateauPoint {
  const n = (singlesPerMin * seconds) / 60;
  const c = (coincPerMin * seconds) / 60;
  return {
    x,
    seconds,
    requestedSeconds: Math.round(seconds),
    singles: [n, 0, 0, 0],
    coincidences: c,
    ratePerMin: coincPerMin,
    sigmaPerMin: Math.sqrt(c) / (seconds / 60),
    singlesPerMin: [singlesPerMin, 0, 0, 0],
    singlesSigmaPerMin: [Math.sqrt(n) / (seconds / 60), 0, 0, 0],
    interval: { hostSeconds: seconds, method: "host" },
    warnings: [],
  };
}

const XS = [300, 400, 500, 600, 700, 800, 900, 1000];

describe("suggestThreshold", () => {
  // Noise falls steeply (x e^-1.2 per 100 mV) up to 500 mV, then a slow fall (x e^-0.1 per 100 mV).
  const kinked = (coinc: (x: number) => number = () => 400): PlateauPoint[] =>
    XS.map((x) => {
      const s =
        x <= 500
          ? 20000 * Math.exp(-1.2 * ((x - 300) / 100))
          : 1808 * Math.exp(-0.1 * ((x - 500) / 100));
      return pt(x, 60, s, coinc(x));
    });

  it("puts the optimum one step above the kink where the noise stops dominating", () => {
    const s = suggestThreshold(kinked(), { channel: 0, stepMv: 100 });
    expect(s.x).toBe(600);
    expect(s.kinkMv).toBe(500);
    expect(s.reason).toMatch(/500 mV/);
    expect(s.warnings).toEqual([]);
  });

  it("does not depend on the order of the points", () => {
    const a = suggestThreshold(kinked(), { channel: 0, stepMv: 100 });
    const b = suggestThreshold([...kinked()].reverse(), { channel: 0, stepMv: 100 });
    expect(b).toEqual(a);
    expect(suggestThreshold(kinked(), { channel: 0, stepMv: 100 })).toEqual(a);
  });

  it("warns when the coincidences have dropped at the suggested threshold", () => {
    const s = suggestThreshold(
      kinked((x) => (x >= 600 ? 250 : 450)),
      { channel: 0, stepMv: 100 },
    );
    expect(s.x).toBe(600);
    expect(s.warnings.length).toBe(1);
    expect(s.warnings[0]).toMatch(/efficiency/i);
  });

  it("gives no suggestion on the real Ch0 scan: the singles fall evenly, no noise kink", () => {
    const singles = [5006.8, 4176.8, 3274.0, 2918.3, 2596.7, 1911.4, 1923.8, 1576.2];
    const coinc = [425.7, 440.7, 450.9, 401.8, 511.2, 409.6, 511.4, 409.6];
    const points = XS.map((x, i) =>
      pt(x, i % 2 === 0 ? 14.8 : 15.4, singles[i] ?? 0, coinc[i] ?? 0),
    );
    const s = suggestThreshold(points, { channel: 0, stepMv: 100 });
    expect(s.x).toBeNull();
    expect(s.kinkMv).toBeNull();
    expect(s.reason).toMatch(/no clear noise kink/i);
    expect(s.reason).toMatch(/300 mV/);
    expect(s.reason).toMatch(/HV plateau/i);
  });

  it("gives no suggestion on a pure exponential and on too few points", () => {
    const flatLog = XS.map((x) => pt(x, 60, 5000 * Math.exp(-0.002 * (x - 300)), 400));
    expect(suggestThreshold(flatLog, { channel: 0, stepMv: 100 }).x).toBeNull();
    const few = suggestThreshold(kinked().slice(0, 4), { channel: 0, stepMv: 100 });
    expect(few.x).toBeNull();
    expect(few.reason).toMatch(/at least 5/);
    expect(suggestThreshold([], { channel: 0, stepMv: 100 }).x).toBeNull();
  });
});
