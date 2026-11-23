import { describe, expect, it } from "vitest";
import type { v2 } from "@muonhub/shared";
import { openNodeSqlite } from "../store/sqlite.js";
import { QuarkNetStore } from "./store.js";
import type { QnMinute, QnSession, ScalerInterval, StoredTrigger } from "./store.js";
import type { EventWords } from "./words.js";

async function mk(): Promise<QuarkNetStore> {
  return new QuarkNetStore(await openNodeSqlite(":memory:"));
}

const config = {
  activeChannels: [0, 1, 2, 3],
  fold: 2,
  gateTicks: 19,
  thresholdsMv: { "0": 300, "1": 300, "2": 300, "3": 300 },
  statusIntervalMin: 1,
  origin: "default" as const,
};
const session = (id = "s1"): QnSession => ({
  id,
  deviceId: "dev",
  startedAt: 1000,
  purpose: "science",
  config,
});
const words = (trigger: number): EventWords => ({
  trigger,
  edges: [0xb2, 0, 0, 0, 0, 0, 0, 0],
  pps: 0x30eafc57,
  gpsTime: "001435.008",
  gpsDate: "060180",
  gpsValid: false,
  satellites: 0,
  status: 0,
  fifoFull: false,
  ppsOutOfTolerance: false,
  ppsDelayMs: 42,
});
const trig = (seq: number, gpsMs: number | null, truncated = false): StoredTrigger => ({
  seq,
  hostTs: 5000 + seq,
  gpsMs,
  multiplicity: 1,
  channels: [{ channel: 0, reNs: 1.5, feNs: 20, totNs: 18.5 }],
  words: [words(100 + seq)],
  truncated,
  decoderVersion: 1,
});
const minute = (ts: number): QnMinute => ({
  deviceId: "dev",
  ts,
  sessionId: "s1",
  coincidences: 3,
  untimed: 1,
  timing: "partial",
  pressureMbar: 1013.2,
  temperatureC: 21.5,
  orphans: 0,
});
const cal = (version: number): v2.Calibration => ({
  schemaVersion: 2,
  deviceId: "dev",
  version,
  validFrom: 1000,
  parameters: { hv0: { value: 0.85, unit: "V", origin: "suggested", locked: false } },
  authorUid: "uid1",
  createdAt: 2000,
});

describe("QuarkNetStore", () => {
  it("round-trips sessions, and ends them", async () => {
    const s = await mk();
    s.insertSession(session());
    expect(s.getSession("s1")).toEqual(session());
    s.endSession("s1", 9000, "unplugged");
    expect(s.getSession("s1")).toMatchObject({ endedAt: 9000, endReason: "unplugged" });
    expect(s.getSession("nope")).toBeNull();
  });

  it("round-trips triggers, including untimed and truncated ones", async () => {
    const s = await mk();
    s.insertSession(session());
    s.insertTrigger("s1", trig(1, 60_000));
    s.insertTrigger("s1", trig(2, null, true));
    s.insertTrigger("s1", trig(3, 200_000));
    // An untimed trigger is placed by its host time (5002 ms here).
    expect(s.triggersBetween("s1", 0, 100_000).map((t) => t.seq)).toEqual([1, 2]);
    expect(s.triggersBetween("s1", 100_000, 300_000).map((t) => t.seq)).toEqual([3]);
    const all = s.triggersBetween("s1", 0, 1e12);
    expect(all).toEqual([trig(1, 60_000), trig(2, null, true), trig(3, 200_000)]);
  });

  it("rejects an invalid trigger on write", async () => {
    const s = await mk();
    s.insertSession(session());
    const bad = { ...trig(1, 0), multiplicity: 9 };
    expect(() => s.insertTrigger("s1", bad)).toThrow();
  });

  it("round-trips scaler intervals with source and reset_before", async () => {
    const s = await mk();
    s.insertSession(session());
    const r: ScalerInterval = {
      startMs: 1000,
      endMs: 61_000,
      s: [10, 20, 30, 40, 5],
      source: "DS",
      resetBefore: true,
    };
    const r2: ScalerInterval = {
      ...r,
      startMs: 61_000,
      endMs: 121_000,
      source: "ST",
      resetBefore: false,
    };
    s.insertScalerInterval("s1", r);
    s.insertScalerInterval("s1", r2);
    expect(s.scalerIntervals("s1")).toEqual([r, r2]);
  });

  it("keeps orphan lines", async () => {
    const s = await mk();
    s.insertSession(session());
    s.insertOrphan("s1", 7000, [words(1), words(2)]);
    expect(s.orphans("s1")).toEqual([{ hostTs: 7000, words: [words(1), words(2)] }]);
  });

  it("stores a minute once; the second insert is a duplicate", async () => {
    const s = await mk();
    expect(s.insertMinute(minute(60_000))).toBe("stored");
    expect(s.insertMinute({ ...minute(60_000), coincidences: 99 })).toBe("duplicate");
    expect(s.minutes("dev", 0, 1e12)).toEqual([minute(60_000)]);
  });

  it("stores absent pressure as NULL, never 0", async () => {
    const s = await mk();
    const rest: QnMinute = { ...minute(120_000) };
    delete rest.pressureMbar;
    delete rest.temperatureC;
    s.insertMinute(rest);
    const [m] = s.minutes("dev", 0, 1e12);
    expect(m).toEqual(rest);
    expect(m && "pressureMbar" in m).toBe(false);
  });

  it("rejects an invalid minute", async () => {
    const s = await mk();
    expect(() => s.insertMinute({ ...minute(60_000), coincidences: -1 })).toThrow();
  });

  it("saves calibrations append-only and returns the latest", async () => {
    const s = await mk();
    expect(s.latestCalibration("dev")).toBeNull();
    s.saveCalibration(cal(1), { kind: "hv", points: [] });
    s.saveCalibration(cal(2), { kind: "hv", points: [] });
    expect(s.latestCalibration("dev")?.version).toBe(2);
    expect(s.listCalibrations("dev").map((c) => c.version)).toEqual([1, 2]);
    expect(s.latestCalibration("other")).toBeNull();
    expect(() => s.saveCalibration(cal(2), { kind: "hv", points: [] })).toThrow();
  });

  it("lists the sessions that were never closed", async () => {
    const s = await mk();
    s.insertSession(session("a"));
    s.insertSession(session("b"));
    s.endSession("a", 2000, "stop");
    expect(s.openSessions().map((x) => x.id)).toEqual(["b"]);
  });
});

describe("lastActivityAt", () => {
  it("is the newest host time among triggers, orphans and scaler intervals; null when none", async () => {
    const st = await mk(); // no raw_lines table in this database
    st.insertSession(session());
    expect(st.lastActivityAt("s1")).toBeNull();
    st.insertScalerInterval("s1", {
      startMs: 1000,
      endMs: 9000,
      s: [1, 2, 3, 4, 5],
      source: "ST",
      resetBefore: false,
    });
    expect(st.lastActivityAt("s1")).toBe(9000);
    st.insertOrphan("s1", 12_000, [words(5)]);
    expect(st.lastActivityAt("s1")).toBe(12_000);
    expect(st.lastActivityAt("other")).toBeNull();
  });
});
