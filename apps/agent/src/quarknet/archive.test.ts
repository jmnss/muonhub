import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore, openNodeSqlite, type SqlDriver } from "../store/sqlite.js";
import { RAW_FLAG_OUTGOING } from "../store/types.js";
import { exportArchive, listSessions, openArchive, selectSessions } from "./archive.js";
import { buildCalibration, saveCalibrationResult } from "./calibration/result.js";
import { QuarkNetStore, type QnSession } from "./store.js";

const T = Date.UTC(2026, 11, 8, 12, 0, 0);
const MIN = 60_000;
const config = {
  activeChannels: [0, 1],
  fold: 2,
  gateTicks: 10,
  thresholdsMv: { "0": 300, "1": 300, "2": 300, "3": 300 },
  statusIntervalMin: 1,
  origin: "manual" as const,
};

let dir = "";
let writer: SqlDriver;
let qn: QuarkNetStore;

const session = (id: string, o: Partial<QnSession> = {}): QnSession => ({
  id,
  deviceId: "quarknet",
  startedAt: T,
  endedAt: T + 3 * MIN,
  endReason: "agent stopped",
  purpose: "science",
  config,
  ...o,
});
const minute = (sessionId: string, i: number, coincidences: number) => ({
  deviceId: "quarknet",
  ts: T + i * MIN,
  sessionId,
  coincidences,
  untimed: 0,
  timing: "full" as const,
  orphans: 0,
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mha-"));
  writer = await openNodeSqlite(join(dir, "agent.db"));
  const local = createSqliteStore(writer);
  qn = new QuarkNetStore(writer);
  qn.insertSession(session("sci1"));
  qn.insertMinute({ ...minute("sci1", 0, 600), pressureMbar: 985.5, temperatureC: 24.6 });
  qn.insertMinute({ ...minute("sci1", 1, 620), untimed: 3, timing: "partial" });
  qn.insertScalerInterval("sci1", {
    startMs: T,
    endMs: T + 59_500,
    s: [4927, 2093, 0, 0, 544],
    source: "ST",
    resetBefore: false,
  });
  qn.insertScalerInterval("sci1", {
    startMs: T + 59_500,
    endMs: T + 120_000,
    s: [9189, 1995, 0, 0, 595],
    source: "ST",
    resetBefore: true,
    received: 594,
    boardSeconds: 60,
  });
  qn.insertTrigger("sci1", {
    seq: 0,
    hostTs: T + 10,
    gpsMs: null,
    multiplicity: 2,
    channels: [
      { channel: 0, reNs: 10, feNs: 60, totNs: 50 },
      { channel: 1, reNs: 12.5 },
    ],
    words: [
      {
        trigger: 1,
        edges: [0x80, 0, 0, 0, 0, 0, 0, 0],
        pps: 1,
        gpsTime: "034547.003",
        gpsDate: "060180",
        gpsValid: false,
        satellites: 0,
        status: 0,
        fifoFull: false,
        ppsOutOfTolerance: false,
        ppsDelayMs: 37,
      },
    ],
    truncated: false,
    decoderVersion: 1,
  });
  // 200 s later by the board's counter, which wrapped round in between.
  qn.insertTrigger("sci1", {
    seq: 1,
    hostTs: T + 10 + 200_400,
    gpsMs: null,
    multiplicity: 2,
    channels: [{ channel: 0, reNs: 10 }],
    words: [
      {
        trigger: (1 + 200 * 25_000_000) % 2 ** 32,
        edges: [0x80, 0, 0, 0, 0, 0, 0, 0],
        pps: 1,
        gpsTime: "034907.003",
        gpsDate: "060180",
        gpsValid: false,
        satellites: 0,
        status: 0,
        fifoFull: false,
        ppsOutOfTolerance: false,
        ppsDelayMs: 37,
      },
    ],
    truncated: false,
    decoderVersion: 1,
  });
  // A calibration session with the false zeros the first version stored.
  qn.insertSession(
    session("cal1", { purpose: "calibration", startedAt: T + 5 * MIN, endedAt: T + 9 * MIN }),
  );
  qn.insertMinute(minute("cal1", 6, 0));
  // Still open: recording now.
  const open = session("sci2", { startedAt: T + 20 * MIN });
  delete open.endedAt;
  delete open.endReason;
  qn.insertSession(open);
  qn.insertMinute(minute("sci2", 21, 0));
  const raw = (text: string, sessionId: string | null, flags = 0) => ({
    deviceId: "quarknet",
    sessionId,
    hostTs: T + 5,
    monotonicNs: "1",
    text,
    byteLength: text.length + 2,
    flags,
  });
  local.appendRawLines([
    raw("CE", "sci1", RAW_FLAG_OUTGOING),
    raw("a", "sci1"),
    raw("x", "sci2"),
    raw("b", "sci1"),
  ]);
  saveCalibrationResult(
    qn,
    buildCalibration({
      deviceId: "quarknet",
      version: 1,
      authorUid: "localoperator",
      createdAt: T,
      choices: [{ kind: "hv", channel: 1, value: 0.9, origin: "manual" }],
    }),
    { kind: "hv", points: [], suggestion: null },
  );
});
afterEach(() => {
  writer.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("listSessions", () => {
  it("summarises every session from a read-only handle while the writer is open", async () => {
    const db = await openArchive(dir);
    const list = listSessions(db);
    expect(list.map((s) => s.id)).toEqual(["sci1", "cal1", "sci2"]);
    expect(list[0]).toMatchObject({
      minutes: 2,
      coincidences: 1220,
      triggers: 2,
      purpose: "science",
    });
    expect(list[2]).toMatchObject({ minutes: 1, endedAt: null });
    expect(() => db.exec("DELETE FROM qn_minutes")).toThrow(/readonly|read-only/i);
    db.close();
  });

  it("calibration minutes are not counted as measurements", async () => {
    const db = await openArchive(dir);
    expect(listSessions(db)[1]).toMatchObject({ id: "cal1", minutes: 0, coincidences: 0 });
    db.close();
  });

  it("says which database is missing", async () => {
    await expect(openArchive(join(dir, "nope"))).rejects.toThrow(/nope.*agent\.db/);
  });
});

describe("selectSessions", () => {
  it("takes science sessions by default, an id prefix, or an overlapping time range", async () => {
    const db = await openArchive(dir);
    const all = listSessions(db);
    const ids = (o: Parameters<typeof selectSessions>[1]) =>
      selectSessions(all, o).map((s) => s.id);
    expect(ids({})).toEqual(["sci1", "sci2"]);
    expect(ids({ ids: ["cal"] })).toEqual(["cal1"]);
    expect(ids({ since: T + 10 * MIN })).toEqual(["sci2"]);
    expect(ids({ until: T + 10 * MIN })).toEqual(["sci1"]);
    expect(() => ids({ ids: ["zzz"] })).toThrow(/no session.*zzz/);
    expect(() => ids({ ids: ["sci"] })).toThrow(/more than one.*sci/);
    db.close();
  });
});

describe("a database from before the received-events count", () => {
  it("gains the column when the agent opens it, and can be exported without it", async () => {
    writer.exec("ALTER TABLE qn_scalers DROP COLUMN received");
    writer.exec("ALTER TABLE qn_scalers DROP COLUMN board_seconds");
    const db = await openArchive(dir);
    const sessions = selectSessions(listSessions(db), { ids: ["sci1"] });
    exportArchive(db, { sessions, outDir: join(dir, "old") });
    expect(readFileSync(join(dir, "old", "scalers.csv"), "utf8")).toContain(
      "60.500,,sci1,9189,1995,0,0,595,yes,,,unknown",
    );
    db.close();
    const again = new QuarkNetStore(writer);
    expect(again.scalerIntervals("sci1")).toHaveLength(2);
    again.insertScalerInterval("sci1", {
      startMs: T + 120_000,
      endMs: T + 180_000,
      s: [1, 1, 0, 0, 1],
      source: "ST",
      resetBefore: true,
      received: 1,
    });
    expect(again.scalerIntervals("sci1")[2]?.received).toBe(1);
  });
});

describe("exportArchive", () => {
  const lines = (f: string): string[] =>
    readFileSync(join(dir, "out", f), "utf8")
      .trimEnd()
      .split("\n");
  const doExport = async (ids: string[], o: { triggers?: boolean; raw?: boolean } = {}) => {
    const db = await openArchive(dir);
    try {
      const sessions = selectSessions(listSessions(db), ids.length > 0 ? { ids } : {});
      return exportArchive(db, { sessions, outDir: join(dir, "out"), ...o });
    } finally {
      db.close();
    }
  };

  it("writes the minutes of science sessions, absent quantities as empty cells", async () => {
    await doExport([]);
    expect(lines("minutes.csv")).toEqual([
      "minute_utc,session_id,coincidences,untimed,timing,board_pressure_mbar,board_temperature_c,orphans,daq_check",
      "2026-12-08T12:00:00.000Z,sci1,600,0,full,985.5,24.6,0,unknown",
      "2026-12-08T12:01:00.000Z,sci1,620,3,partial,,,0,ok",
      "2026-12-08T12:21:00.000Z,sci2,0,0,full,,,0,unknown",
    ]);
    expect(readdirSync(join(dir, "out")).sort()).toEqual([
      "hours.csv",
      "minutes.csv",
      "scalers.csv",
      "sessions.json",
    ]);
  });

  it("never exports the minutes of a calibration session, even when it is asked for by name", async () => {
    await doExport(["cal1"]);
    expect(lines("minutes.csv")).toHaveLength(1);
  });

  it("writes the scaler intervals and says which rows are interval counts", async () => {
    await doExport(["sci1"]);
    expect(lines("scalers.csv")).toEqual([
      "start_utc,end_utc,seconds,board_seconds,session_id,ch0,ch1,ch2,ch3,coincidences,interval_counts,events_received,s4_minus_received,daq_check",
      "2026-12-08T12:00:00.000Z,2026-12-08T12:00:59.500Z,59.500,,sci1,4927,2093,0,0,544,no,,,unknown",
      "2026-12-08T12:00:59.500Z,2026-12-08T12:02:00.000Z,60.500,60,sci1,9189,1995,0,0,595,yes,594,1,ok",
    ]);
  });

  it("keeps the configuration of each session and every calibration in sessions.json", async () => {
    await doExport(["sci1"]);
    const j = JSON.parse(lines("sessions.json").join("\n")) as {
      sessions: { id: string; config: unknown }[];
      calibrations: { calibration: { parameters: Record<string, { value: number }> } }[];
    };
    expect(j.sessions).toHaveLength(1);
    expect(j.sessions[0]?.config).toEqual(config);
    expect(j.calibrations[0]?.calibration.parameters["hvCh1V"]?.value).toBe(0.9);
  });

  it("writes hourly rates from the hardware counters timed by the board", async () => {
    await doExport(["sci1"]);
    expect(lines("hours.csv")).toEqual([
      "hour_utc,session_id,intervals,board_seconds,coverage,coincidences,coincidences_per_min,error_per_min,ch0_per_min,ch1_per_min,ch2_per_min,ch3_per_min,lost_intervals,unchecked_intervals,untimed_intervals",
      "2026-12-08T12:00:00.000Z,sci1,1,60,0.0167,595,595.00,24.39,9189.00,1995.00,0.00,0.00,0,0,0",
    ]);
  });

  it("says where and how it was measured, and what is not corrected", async () => {
    const db = await openArchive(dir);
    const site = { name: "LEOPARD", altitudeM: 2320, axisZenithDeg: 0, separationCm: 50 };
    exportArchive(db, {
      sessions: selectSessions(listSessions(db), { ids: ["sci1"] }),
      outDir: join(dir, "site"),
      site,
    });
    db.close();
    const j = JSON.parse(readFileSync(join(dir, "site", "sessions.json"), "utf8")) as {
      site: unknown;
      notes: Record<string, string>;
    };
    expect(j.site).toEqual(site);
    expect(j.notes["deadTime"]).toMatch(/not corrected/);
    expect(j.notes["boardPressure"]).toMatch(/not calibrated/);
    expect(j.notes["site"]).toMatch(/when exported/);
  });

  it("writes triggers and the raw board text only on request", async () => {
    await doExport(["sci1"], { triggers: true, raw: true });
    expect(lines("triggers.csv")).toEqual([
      "session_id,seq,host_utc,gps_utc,board_counter,board_s,multiplicity,ch0_re_ns,ch0_fe_ns,ch0_tot_ns,ch1_re_ns,ch1_fe_ns,ch1_tot_ns,ch2_re_ns,ch2_fe_ns,ch2_tot_ns,ch3_re_ns,ch3_fe_ns,ch3_tot_ns,truncated",
      "sci1,0,2026-12-08T12:00:00.010Z,,1,0.00000000,2,10,60,50,12.5,,,,,,,,,no",
      "sci1,1,2026-12-08T12:03:20.410Z,,705032705,200.00000000,2,10,,,,,,,,,,,,no",
    ]);
    expect(readFileSync(join(dir, "out", "raw-sci1.txt"), "utf8")).toBe("a\r\nb\r\n");
  });

  it("refuses a directory that already has files in it", async () => {
    await doExport(["sci1"]);
    writeFileSync(join(dir, "out", "minutes.csv"), "mine");
    await expect(doExport(["sci1"])).rejects.toThrow(/not empty/);
    expect(readFileSync(join(dir, "out", "minutes.csv"), "utf8")).toBe("mine");
  });

  it("the export is readable only by its owner (it holds the site's position)", async () => {
    const names = await doExport(["sci1"], { raw: true, triggers: true });
    expect(statSync(join(dir, "out")).mode & 0o777).toBe(0o700);
    for (const n of names) expect(statSync(join(dir, "out", n)).mode & 0o777).toBe(0o600);
  });

  it("refuses an output path that is a link, even to an empty directory of the user", async () => {
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "out"));
    await expect(doExport(["sci1"])).rejects.toThrow(/symbolic link/);
    expect(readdirSync(join(dir, "elsewhere"))).toEqual([]);
  });

  it("refuses an output path that is a file", async () => {
    writeFileSync(join(dir, "out"), "");
    await expect(doExport(["sci1"])).rejects.toThrow(/not a directory/);
  });

  it("does not create the output directory when there is nothing to export", async () => {
    const db = await openArchive(dir);
    expect(() => exportArchive(db, { sessions: [], outDir: join(dir, "o2") })).toThrow(
      /no sessions/,
    );
    expect(existsSync(join(dir, "o2"))).toBe(false);
    db.close();
  });
});
