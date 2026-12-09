import { describe, expect, it } from "vitest";
import { StallDetector, checkMinute, checkScalers } from "./daq-check.js";

/** Feeds `n` triggers `stepMs` apart; returns the time of the last one. */
function feed(d: StallDetector, from: number, n: number, stepMs: number): number {
  let t = from;
  for (let i = 0; i < n; i++) {
    t += stepMs;
    expect(d.observe(t)).toBeNull();
  }
  return t;
}

describe("StallDetector", () => {
  it("knows nothing until it has seen enough triggers", () => {
    const d = new StallDetector();
    const t = feed(d, 0, 50, 100);
    expect(d.confirmedUntil).toBeNull();
    expect(d.observe(t + 60_000)).toBeNull();
  });

  it("a pause no Poisson process at this rate could make is a stall, and it starts at the last trigger", () => {
    const d = new StallDetector();
    const t = feed(d, 0, 200, 100);
    expect(d.observe(t + 4900)).toBeNull();
    expect(d.observe(t + 4900 + 5100)).toBe(t + 4900);
  });

  it("the limit grows for a slow detector: 30 mean intervals", () => {
    const d = new StallDetector();
    const t = feed(d, 0, 200, 1000);
    expect(d.observe(t + 29_000)).toBeNull();
    // 201 intervals of 1.14 s on average: the limit is now 34.2 s.
    expect(d.observe(t + 29_000 + 35_000)).toBe(t + 29_000);
  });

  it("a real drop of the rate by half is never a stall", () => {
    const d = new StallDetector();
    let t = feed(d, 0, 2000, 100);
    let seed = 12345;
    const uniform = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed + 0.5) / 2147483648;
    };
    for (let i = 0; i < 100_000; i++) {
      t += -Math.log(uniform()) * 200;
      expect(d.observe(t)).toBeNull();
    }
  });

  it("stalls do not teach it that silence is normal, and a clock stepped back is not a pause", () => {
    const d = new StallDetector();
    let t = feed(d, 0, 200, 100);
    for (let i = 0; i < 50; i++) {
      expect(d.observe(t + 20_000)).toBe(t);
      t += 20_000;
    }
    expect(d.observe(t - 700)).toBeNull();
    expect(d.confirmedUntil).toBe(t);
  });
});

describe("StallDetector across a change of clock", () => {
  it("the first trigger timed by GPS after host-timed ones is not compared with them", () => {
    const d = new StallDetector();
    const t = feed(d, 0, 200, 100);
    // The computer's clock is 40 s behind GPS: the GPS times jump ahead, then go on normally.
    expect(d.observe(t + 40_100, "gps")).toBeNull();
    expect(d.observe(t + 40_200, "gps")).toBeNull();
    expect(d.confirmedUntil).toBe(t + 40_200);
    // Ahead instead: going back to the host clock is not a pause either, nor a reason to wait.
    expect(d.observe(t + 300, "host")).toBeNull();
    expect(d.confirmedUntil).toBe(t + 300);
    expect(d.observe(t + 300 + 6000, "host")).toBe(t + 300);
  });
});

describe("checkScalers (hardware counter against events received)", () => {
  it("passes the real LEOPARD intervals and small boundary differences", () => {
    expect(checkScalers(544, 543)).toBe("ok");
    expect(checkScalers(595, 594)).toBe("ok");
    expect(checkScalers(10, 6)).toBe("ok");
  });
  it("fails when events are missing, and is unknown when they were not counted", () => {
    expect(checkScalers(595, 560)).toBe("lost");
    expect(checkScalers(595, 0)).toBe("lost");
    expect(checkScalers(595, null)).toBe("unknown");
  });
  it("allows 0.2 % at high rates: 1 % would hide losses as large as a pressure effect", () => {
    expect(checkScalers(3000, 2995)).toBe("ok");
    expect(checkScalers(3000, 2990)).toBe("lost");
  });
  it("a low rate that both agree on is not a fault", () => {
    expect(checkScalers(300, 300)).toBe("ok");
    expect(checkScalers(0, 0)).toBe("ok");
  });
});

describe("checkMinute", () => {
  const iv = (startMs: number, endMs: number, s4: number, received: number | null) => ({
    startMs,
    endMs,
    s4,
    received,
  });
  it("is ok when the intervals that cover it are ok", () => {
    expect(checkMinute(60_000, [iv(30_000, 90_000, 600, 600), iv(90_000, 150_000, 600, 599)])).toBe(
      "ok",
    );
  });
  it("is lost when any interval touching it lost events", () => {
    expect(checkMinute(60_000, [iv(30_000, 90_000, 600, 600), iv(90_000, 150_000, 600, 400)])).toBe(
      "lost",
    );
    expect(checkMinute(60_000, [iv(0, 59_000, 600, 1), iv(59_500, 121_000, 600, 600)])).toBe("ok");
  });
  it("is unknown when it is not covered to its end, or not counted", () => {
    expect(checkMinute(60_000, [iv(30_000, 90_000, 600, 600)])).toBe("unknown");
    expect(checkMinute(60_000, [])).toBe("unknown");
    expect(checkMinute(60_000, [iv(30_000, 150_000, 600, null)])).toBe("unknown");
  });
});
