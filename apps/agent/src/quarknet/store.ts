/**
 * QuarkNet local tables (spec 0093 FR3, ADR-006). Derived layers over the append-only `raw_lines`:
 * sessions, triggers, orphan lines, scaler intervals, minutes and calibrations. Every row is
 * zod-validated on write and on read.
 */
import { z } from "zod";
import { v2 } from "@muonhub/shared";
import type { SqlDriver } from "../store/sqlite.js";
import type { EventWords } from "./words.js";
import type { ChannelEdge } from "./assembler.js";

const Ms = z.number().int().nonnegative();
const Id = z.string().min(1);

export const QnSessionConfigSchema = z.object({
  activeChannels: z.array(z.number().int().min(0).max(3)).max(4),
  fold: z.number().int().min(1).max(4),
  gateTicks: z.number().int().nonnegative(),
  thresholdsMv: z.object({ "0": z.number(), "1": z.number(), "2": z.number(), "3": z.number() }),
  statusIntervalMin: z.number().nonnegative(),
  origin: z.enum(["default", "calibration", "manual"]),
});
export type QnSessionConfig = z.infer<typeof QnSessionConfigSchema>;

export const QnSessionSchema = z.object({
  id: Id,
  deviceId: Id,
  startedAt: Ms,
  endedAt: Ms.optional(),
  endReason: z.string().optional(),
  purpose: z.enum(["science", "calibration"]),
  config: QnSessionConfigSchema,
});
export type QnSession = z.infer<typeof QnSessionSchema>;

const EventWordsSchema = z.object({
  trigger: z.number().int().nonnegative(),
  edges: z.array(z.number().int().min(0).max(255)).length(8),
  pps: z.number().int().nonnegative(),
  gpsTime: z.string(),
  gpsDate: z.string(),
  gpsValid: z.boolean(),
  satellites: z.number().int().nonnegative(),
  status: z.number().int().nonnegative(),
  fifoFull: z.boolean(),
  ppsOutOfTolerance: z.boolean(),
  ppsDelayMs: z.number(),
});
export const ChannelEdgeSchema = z.object({
  channel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  reNs: z.number().optional(),
  feNs: z.number().optional(),
  totNs: z.number().optional(),
});

export const StoredTriggerSchema = z.object({
  /** Per-session ordinal of the trigger (the board's own counter wraps and restarts). */
  seq: z.number().int().nonnegative(),
  hostTs: Ms,
  /** GPS UTC of the trigger; null when untimed (no valid GPS time). */
  gpsMs: Ms.nullable(),
  multiplicity: z.number().int().min(0).max(4),
  channels: z.array(ChannelEdgeSchema),
  words: z.array(EventWordsSchema).min(1),
  truncated: z.boolean(),
  decoderVersion: z.number().int().positive(),
});
export interface StoredTrigger {
  seq: number;
  hostTs: number;
  gpsMs: number | null;
  multiplicity: number;
  channels: ChannelEdge[];
  words: EventWords[];
  truncated: boolean;
  decoderVersion: number;
}

export const ScalerIntervalSchema = z.object({
  startMs: Ms,
  endMs: Ms,
  s: z.tuple([Ms, Ms, Ms, Ms, Ms]),
  source: z.enum(["ST", "DS"]),
  /**
   * True when the interval started at an `RB` or an `ST` mode-3 reset, so `s` are interval counts;
   * false means the board reported running totals.
   */
  resetBefore: z.boolean(),
  /**
   * Events received on the serial line in the interval, to compare with the hardware counter `s[4]`.
   * Absent when the interval is a running total, or was stored before this was counted.
   */
  received: Ms.optional(),
  /** Length by the board's own clock (whole seconds, see board-interval.ts); absent when unknown. */
  boardSeconds: z.number().positive().optional(),
});
export type ScalerInterval = z.infer<typeof ScalerIntervalSchema>;

export const QnMinuteSchema = z.object({
  deviceId: Id,
  /** Minute start, epoch ms (multiple of 60 000). */
  ts: Ms.refine((n) => n % 60_000 === 0, "minute start"),
  sessionId: Id,
  coincidences: Ms,
  untimed: Ms,
  timing: z.enum(["full", "partial"]),
  /** Mean barometer reading in mbar (the board reports mbar; 1 mbar = 1 hPa). Absent when none. */
  pressureMbar: z.number().finite().optional(),
  temperatureC: z.number().finite().optional(),
  orphans: Ms,
});
export type QnMinute = z.infer<typeof QnMinuteSchema>;

/** Plateau / threshold-scan points behind a calibration (shape owned by Task 10; kept as JSON). */
export const PlateauDataSchema = z.record(z.string(), z.unknown());
export type PlateauData = z.infer<typeof PlateauDataSchema>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS qn_sessions (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  end_reason TEXT, purpose TEXT NOT NULL CHECK (purpose IN ('science','calibration')),
  config TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS qn_triggers (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, host_ts INTEGER NOT NULL, gps_ms INTEGER,
  multiplicity INTEGER NOT NULL, channels TEXT NOT NULL, words TEXT NOT NULL,
  truncated INTEGER NOT NULL, decoder_version INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS qn_orphans (
  session_id TEXT NOT NULL, host_ts INTEGER NOT NULL, words TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS qn_scalers (
  session_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  s0 INTEGER NOT NULL, s1 INTEGER NOT NULL, s2 INTEGER NOT NULL, s3 INTEGER NOT NULL,
  s4 INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ST','DS')), reset_before INTEGER NOT NULL,
  received INTEGER, board_seconds REAL,
  PRIMARY KEY (session_id, start_ms, source)
);
CREATE TABLE IF NOT EXISTS qn_minutes (
  device_id TEXT NOT NULL, ts INTEGER NOT NULL, session_id TEXT NOT NULL,
  coincidences INTEGER NOT NULL, untimed INTEGER NOT NULL,
  timing TEXT NOT NULL CHECK (timing IN ('full','partial')),
  pressure_mbar REAL, temperature_c REAL, orphans INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, ts)
);
CREATE TABLE IF NOT EXISTS qn_calibrations (
  device_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, plateau TEXT NOT NULL,
  PRIMARY KEY (device_id, version)
);
`;

const str = (v: unknown): string => String(v);
const num = (v: unknown): number => Number(v);
const json = (v: unknown): unknown => JSON.parse(str(v));

export class QuarkNetStore {
  constructor(private readonly db: SqlDriver) {
    db.exec(SCHEMA);
    // Columns added on 2026-12-08 to a database made before: its old rows keep them unknown.
    const columns = new Set(db.all("PRAGMA table_info(qn_scalers)").map((c) => c["name"]));
    if (!columns.has("received")) db.exec("ALTER TABLE qn_scalers ADD COLUMN received INTEGER");
    if (!columns.has("board_seconds")) {
      db.exec("ALTER TABLE qn_scalers ADD COLUMN board_seconds REAL");
    }
  }

  insertSession(input: QnSession): void {
    const s = QnSessionSchema.parse(input);
    this.db.run(
      `INSERT INTO qn_sessions (id, device_id, started_at, ended_at, end_reason, purpose, config)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        s.id,
        s.deviceId,
        s.startedAt,
        s.endedAt ?? null,
        s.endReason ?? null,
        s.purpose,
        JSON.stringify(s.config),
      ],
    );
  }

  endSession(id: string, at: number, reason: string): void {
    const r = this.db.run("UPDATE qn_sessions SET ended_at = ?, end_reason = ? WHERE id = ?", [
      Ms.parse(at),
      reason,
      id,
    ]);
    if (r.changes === 0) throw new Error(`unknown QuarkNet session ${id}`);
  }

  getSession(id: string): QnSession | null {
    const r = this.db.get("SELECT * FROM qn_sessions WHERE id = ?", [id]);
    if (r === undefined) return null;
    return QnSessionSchema.parse({
      id: str(r["id"]),
      deviceId: str(r["device_id"]),
      startedAt: num(r["started_at"]),
      ...(r["ended_at"] === null ? {} : { endedAt: num(r["ended_at"]) }),
      ...(r["end_reason"] === null ? {} : { endReason: str(r["end_reason"]) }),
      purpose: r["purpose"],
      config: json(r["config"]),
    });
  }

  /** Sessions never closed (the agent died while they were open); the agent closes them at start. */
  openSessions(): QnSession[] {
    return this.db
      .all("SELECT id FROM qn_sessions WHERE ended_at IS NULL ORDER BY started_at")
      .map((r) => this.getSession(str(r["id"])))
      .filter((s): s is QnSession => s !== null);
  }

  /**
   * The newest host time recorded for a session: its raw lines (when the raw layer shares this
   * database), triggers, orphans and scaler intervals; `null` when it has none. A session a crash
   * left open is ended here, not at the restart time (the agent was not recording in between).
   */
  lastActivityAt(sessionId: string): number | null {
    const queries = [
      "SELECT MAX(host_ts) AS t FROM qn_triggers WHERE session_id = ?",
      "SELECT MAX(host_ts) AS t FROM qn_orphans WHERE session_id = ?",
      "SELECT MAX(end_ms) AS t FROM qn_scalers WHERE session_id = ?",
    ];
    if (this.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw_lines'"))
      queries.push("SELECT MAX(host_ts) AS t FROM raw_lines WHERE session_id = ?");
    let newest: number | null = null;
    for (const q of queries) {
      const t = this.db.get(q, [sessionId])?.["t"];
      if (t !== null && t !== undefined && (newest === null || num(t) > newest)) newest = num(t);
    }
    return newest;
  }

  insertTrigger(sessionId: string, input: StoredTrigger): void {
    const t = StoredTriggerSchema.parse(input);
    this.db.run(
      `INSERT INTO qn_triggers (session_id, seq, host_ts, gps_ms, multiplicity, channels, words,
         truncated, decoder_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        t.seq,
        t.hostTs,
        t.gpsMs,
        t.multiplicity,
        JSON.stringify(t.channels),
        JSON.stringify(t.words),
        t.truncated ? 1 : 0,
        t.decoderVersion,
      ],
    );
  }

  /** Triggers with `fromMs <= (gpsMs ?? hostTs) < toMs`, in sequence order. */
  triggersBetween(sessionId: string, fromMs: number, toMs: number): StoredTrigger[] {
    return this.db
      .all(
        `SELECT * FROM qn_triggers WHERE session_id = ? AND COALESCE(gps_ms, host_ts) >= ?
         AND COALESCE(gps_ms, host_ts) < ? ORDER BY seq`,
        [sessionId, fromMs, toMs],
      )
      .map(
        (r) =>
          StoredTriggerSchema.parse({
            seq: num(r["seq"]),
            hostTs: num(r["host_ts"]),
            gpsMs: r["gps_ms"] === null ? null : num(r["gps_ms"]),
            multiplicity: num(r["multiplicity"]),
            channels: json(r["channels"]),
            words: json(r["words"]),
            truncated: num(r["truncated"]) === 1,
            decoderVersion: num(r["decoder_version"]),
          }) as StoredTrigger,
      );
  }

  /** A continuation line that belonged to no trigger: kept so no line is ever lost. */
  insertOrphan(sessionId: string, hostTs: number, words: readonly EventWords[]): void {
    const w = z.array(EventWordsSchema).min(1).parse(words);
    this.db.run("INSERT INTO qn_orphans (session_id, host_ts, words) VALUES (?, ?, ?)", [
      sessionId,
      Ms.parse(hostTs),
      JSON.stringify(w),
    ]);
  }

  orphans(sessionId: string): Array<{ hostTs: number; words: EventWords[] }> {
    return this.db
      .all("SELECT * FROM qn_orphans WHERE session_id = ? ORDER BY rowid", [sessionId])
      .map((r) => ({
        hostTs: num(r["host_ts"]),
        words: z.array(EventWordsSchema).parse(json(r["words"])) as EventWords[],
      }));
  }

  insertScalerInterval(sessionId: string, input: ScalerInterval): void {
    const r = ScalerIntervalSchema.parse(input);
    this.db.run(
      `INSERT INTO qn_scalers (session_id, start_ms, end_ms, s0, s1, s2, s3, s4, source, reset_before,
         received, board_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        r.startMs,
        r.endMs,
        ...r.s,
        r.source,
        r.resetBefore ? 1 : 0,
        r.received ?? null,
        r.boardSeconds ?? null,
      ],
    );
  }

  scalerIntervals(sessionId: string): ScalerInterval[] {
    return this.db
      .all("SELECT * FROM qn_scalers WHERE session_id = ? ORDER BY start_ms, source", [sessionId])
      .map((r) =>
        ScalerIntervalSchema.parse({
          startMs: num(r["start_ms"]),
          endMs: num(r["end_ms"]),
          s: [r["s0"], r["s1"], r["s2"], r["s3"], r["s4"]].map(num),
          source: r["source"],
          resetBefore: num(r["reset_before"]) === 1,
          ...(r["received"] === null ? {} : { received: num(r["received"]) }),
          ...(r["board_seconds"] === null ? {} : { boardSeconds: num(r["board_seconds"]) }),
        }),
      );
  }

  insertMinute(input: QnMinute): "stored" | "duplicate" {
    const m = QnMinuteSchema.parse(input);
    const r = this.db.run(
      `INSERT OR IGNORE INTO qn_minutes (device_id, ts, session_id, coincidences, untimed, timing,
         pressure_mbar, temperature_c, orphans) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        m.deviceId,
        m.ts,
        m.sessionId,
        m.coincidences,
        m.untimed,
        m.timing,
        m.pressureMbar ?? null,
        m.temperatureC ?? null,
        m.orphans,
      ],
    );
    return r.changes === 0 ? "duplicate" : "stored";
  }

  minutes(deviceId: string, fromTs: number, toTs: number): QnMinute[] {
    return this.db
      .all("SELECT * FROM qn_minutes WHERE device_id = ? AND ts >= ? AND ts < ? ORDER BY ts", [
        deviceId,
        fromTs,
        toTs,
      ])
      .map((r) =>
        QnMinuteSchema.parse({
          deviceId: str(r["device_id"]),
          ts: num(r["ts"]),
          sessionId: str(r["session_id"]),
          coincidences: num(r["coincidences"]),
          untimed: num(r["untimed"]),
          timing: r["timing"],
          ...(r["pressure_mbar"] === null ? {} : { pressureMbar: num(r["pressure_mbar"]) }),
          ...(r["temperature_c"] === null ? {} : { temperatureC: num(r["temperature_c"]) }),
          orphans: num(r["orphans"]),
        }),
      );
  }

  /** Append-only: a version is never replaced (a repeated version throws). */
  saveCalibration(input: v2.Calibration, plateau: PlateauData): void {
    const c = v2.CalibrationSchema.parse(input);
    const p = PlateauDataSchema.parse(plateau);
    this.db.run(
      "INSERT INTO qn_calibrations (device_id, version, body, plateau) VALUES (?, ?, ?, ?)",
      [c.deviceId, c.version, JSON.stringify(c), JSON.stringify(p)],
    );
  }

  latestCalibration(deviceId: string): v2.Calibration | null {
    const r = this.db.get(
      "SELECT body FROM qn_calibrations WHERE device_id = ? ORDER BY version DESC LIMIT 1",
      [deviceId],
    );
    return r === undefined ? null : v2.CalibrationSchema.parse(json(r["body"]));
  }

  listCalibrations(deviceId: string): v2.Calibration[] {
    return this.db
      .all("SELECT body FROM qn_calibrations WHERE device_id = ? ORDER BY version", [deviceId])
      .map((r) => v2.CalibrationSchema.parse(json(r["body"])));
  }
}
