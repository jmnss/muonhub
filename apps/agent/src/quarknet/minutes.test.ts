import { describe, expect, it } from "vitest";
import { QnMinuteBuilder } from "./minutes.js";

const M = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % M); // a minute boundary
const mk = () => new QnMinuteBuilder({ deviceId: "dev", sessionId: "sess" });

describe("QnMinuteBuilder", () => {
  it("discards the first and last partial minutes and counts them", () => {
    const b = mk();
    b.addTrigger(T0 + 30_000, T0 + 30_000); // first minute is partial
    b.addTrigger(T0 + M + 10_000, T0 + M + 10_000);
    b.addTrigger(T0 + M + 20_000, T0 + M + 20_000);
    b.addTrigger(T0 + 2 * M + 5_000, T0 + 2 * M + 5_000); // last minute is partial
    const out = b.close(T0 + 2 * M + 30_000);
    expect(out.map((m) => [m.ts, m.coincidences, m.timing, m.untimed])).toEqual([
      [T0 + M, 2, "full", 0],
    ]);
    expect(b.discarded).toBe(2);
  });

  it("a minute starting exactly on the boundary is complete", () => {
    const b = mk();
    b.addTrigger(T0, T0);
    const out = b.close(T0 + M);
    expect(out.map((m) => m.ts)).toEqual([T0]);
    expect(b.discarded).toBe(0);
  });

  it("untimed triggers flag the minute as partial, bucketed by host time", () => {
    const b = mk();
    b.advance(T0);
    b.addTrigger(T0 + 1_000, T0 + 1_000);
    b.addTrigger(null, T0 + 2_000);
    const out = b.close(T0 + M);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ coincidences: 2, untimed: 1, timing: "partial" });
  });

  it("buckets timed triggers by GPS minute, not host minute", () => {
    const b = mk();
    b.advance(T0);
    b.addTrigger(T0 + 59_900, T0 + M + 100); // host already in the next minute
    const out = b.close(T0 + 2 * M);
    expect(out.map((m) => [m.ts, m.coincidences])).toEqual([
      [T0, 1],
      [T0 + M, 0],
    ]);
  });

  it("pressure and temperature are means of the readings in the minute, absent when none", () => {
    const b = mk();
    b.advance(T0);
    b.addEnv(T0 + 10_000, 1000, 20);
    b.addEnv(T0 + 40_000, 1002, 22);
    b.addEnv(T0 + M + 5_000, undefined, 30);
    const out = b.close(T0 + 3 * M);
    expect(out[0]?.pressureMbar).toBeCloseTo(1001);
    expect(out[0]?.temperatureC).toBeCloseTo(21);
    expect(out[1]?.pressureMbar).toBeUndefined();
    expect("pressureMbar" in (out[1] ?? {})).toBe(false);
    expect(out[1]?.temperatureC).toBe(30);
    expect(out[2]?.pressureMbar).toBeUndefined();
    expect(out[2]?.temperatureC).toBeUndefined();
  });

  it("a covered minute with zero triggers is a real zero", () => {
    const b = mk();
    b.advance(T0);
    b.addTrigger(T0 + 5_000, T0 + 5_000);
    b.addTrigger(T0 + 3 * M + 5_000, T0 + 3 * M + 5_000);
    const out = b.close(T0 + 4 * M);
    expect(out.map((m) => m.coincidences)).toEqual([1, 0, 0, 1]);
  });

  it("a gap in coverage is not emitted as zeros", () => {
    const b = mk();
    b.advance(T0);
    b.addTrigger(T0 + 5_000, T0 + 5_000);
    b.advance(T0 + M); // minute 0 complete
    b.gap(T0 + 90_000, T0 + 4 * M + 30_000);
    b.addTrigger(T0 + 4 * M + 40_000, T0 + 4 * M + 40_000);
    b.addTrigger(T0 + 5 * M + 1_000, T0 + 5 * M + 1_000);
    const out = [...b.close(T0 + 6 * M)];
    const all = out.map((m) => m.ts);
    expect(all).toEqual([T0 + 5 * M]); // minutes 1..4 touch the gap; minute 0 was emitted by advance
  });

  it("advance emits complete minutes once, never twice", () => {
    const b = mk();
    b.advance(T0);
    b.addTrigger(T0 + 1_000, T0 + 1_000);
    expect(b.advance(T0 + M - 1)).toEqual([]);
    expect(b.advance(T0 + M)).toHaveLength(1);
    expect(b.advance(T0 + M + 10)).toEqual([]);
    expect(b.close(T0 + M + 20)).toEqual([]);
  });

  it("counts orphans per minute", () => {
    const b = mk();
    b.advance(T0);
    b.addOrphan(T0 + 1_000);
    b.addOrphan(T0 + 2_000);
    expect(b.close(T0 + M)[0]?.orphans).toBe(2);
  });

  it("counts a trigger that arrives after its minute was emitted", () => {
    const b = mk();
    b.advance(T0);
    b.advance(T0 + M);
    b.addTrigger(T0 + 10, T0 + M + 10);
    expect(b.late).toBe(1);
  });

  it("names the decided minutes that received late items (they were already stored as complete)", () => {
    const b = mk();
    b.advance(T0);
    b.advance(T0 + M);
    b.addTrigger(T0 + 10, T0 + M + 10);
    b.addTrigger(T0 + 20, T0 + M + 20);
    expect(b.late).toBe(2);
    expect(b.lateMinutes).toEqual([T0]);
  });

  it("a skipped (gap) minute that gets a late item is also named", () => {
    const b = mk();
    b.advance(T0);
    b.gap(T0 + 10_000, T0 + 50_000);
    b.advance(T0 + M);
    b.addTrigger(T0 + 55_000, T0 + M + 100);
    expect(b.gapMinutes).toBe(1);
    expect(b.lateMinutes).toEqual([T0]);
  });
});
