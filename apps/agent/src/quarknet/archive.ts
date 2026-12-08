/**
 * Reading what was recorded: the session list and the export to plain files (spec 0093 FR3). It
 * opens the database read-only, so it works while a recording is running and cannot alter data.
 * Large tables are read in pages: a session may hold millions of triggers.
 *
 * Only science sessions have per-minute records. Calibration minutes stored by earlier versions are
 * false zeros (the board sends no events after `RB`), so they are never listed or exported.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { v2 } from "@muonhub/shared";
import { openNodeSqlite, type SqlDriver } from "../store/sqlite.js";
import { RAW_FLAG_OUTGOING } from "../store/types.js";
import { checkMinute, checkScalers } from "./daq-check.js";
import {
  ChannelEdgeSchema,
  PlateauDataSchema,
  QnSessionConfigSchema,
  type QnSessionConfig,
} from "./store.js";

const PAGE = 5000;
/** Raw lines are looked up by host time around the session; the host clock may step a little. */
const CLOCK_MARGIN_MS = 5 * 60_000;

export interface SessionSummary {
  id: string;
  purpose: "science" | "calibration";
  startedAt: number;
  /** null: still open (recording now, or the process died and the next start will close it). */
  endedAt: number | null;
  endReason: string | null;
  config: QnSessionConfig;
  /** Complete minutes (science sessions only) and the coincidences counted in them. */
  minutes: number;
  coincidences: number;
  triggers: number;
}

const SummaryRowSchema = z.object({
  id: z.string(),
  purpose: z.enum(["science", "calibration"]),
  started_at: z.number(),
  ended_at: z.number().nullable(),
  end_reason: z.string().nullable(),
  config: z.string(),
  minutes: z.number(),
  coincidences: z.number(),
  triggers: z.number(),
});

export async function openArchive(stateDir: string): Promise<SqlDriver> {
  const path = join(stateDir, "agent.db");
  if (!existsSync(path)) throw new Error(`nothing recorded yet: ${path} does not exist`);
  return openNodeSqlite(path, { readOnly: true });
}

export function listSessions(db: SqlDriver): SessionSummary[] {
  return db
    .all(
      `SELECT s.id, s.purpose, s.started_at, s.ended_at, s.end_reason, s.config,
         COALESCE(m.n, 0) AS minutes, COALESCE(m.c, 0) AS coincidences,
         COALESCE((SELECT MAX(seq) + 1 FROM qn_triggers t WHERE t.session_id = s.id), 0) AS triggers
       FROM qn_sessions s
       LEFT JOIN (SELECT session_id, COUNT(*) AS n, SUM(coincidences) AS c
                  FROM qn_minutes GROUP BY session_id) m
         ON m.session_id = s.id AND s.purpose = 'science'
       ORDER BY s.started_at`,
    )
    .map((row) => {
      const r = SummaryRowSchema.parse(row);
      return {
        id: r.id,
        purpose: r.purpose,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        endReason: r.end_reason,
        config: QnSessionConfigSchema.parse(JSON.parse(r.config)),
        minutes: r.minutes,
        coincidences: r.coincidences,
        triggers: r.triggers,
      };
    });
}

/** Sessions by id prefix, or every science session; in both cases only those touching the range. */
export function selectSessions(
  all: readonly SessionSummary[],
  o: { ids?: readonly string[]; since?: number; until?: number },
): SessionSummary[] {
  let chosen = all.filter((s) => s.purpose === "science");
  if (o.ids !== undefined && o.ids.length > 0) {
    const wanted = new Set<SessionSummary>();
    for (const id of o.ids) {
      const matches = all.filter((s) => s.id === id || s.id.startsWith(id));
      const exact = matches.find((s) => s.id === id);
      if (matches.length === 0) throw new Error(`no session starts with "${id}"`);
      if (exact === undefined && matches.length > 1) {
        throw new Error(`more than one session starts with "${id}": give more characters`);
      }
      wanted.add(exact ?? (matches[0] as SessionSummary));
    }
    chosen = all.filter((s) => wanted.has(s));
  }
  return chosen.filter(
    (s) =>
      (o.since === undefined || (s.endedAt ?? Number.POSITIVE_INFINITY) >= o.since) &&
      (o.until === undefined || s.startedAt < o.until),
  );
}

/**
 * The text the board sent in a session, exactly as stored: commands excluded, in order, each line
 * followed by `\r\n` (the board's terminator), so it can be uploaded to QuarkNet's e-Lab.
 */
export function* rawSessionText(
  db: SqlDriver,
  s: Pick<SessionSummary, "id" | "startedAt" | "endedAt">,
): Generator<string> {
  // The id range comes from the host-time index; there is no index on the session id.
  const range = db.get(
    "SELECT MIN(id) AS lo, MAX(id) AS hi FROM raw_lines WHERE host_ts >= ? AND host_ts <= ?",
    [
      s.startedAt - CLOCK_MARGIN_MS,
      s.endedAt === null ? Number.MAX_SAFE_INTEGER : s.endedAt + CLOCK_MARGIN_MS,
    ],
  );
  if (range === undefined || range["lo"] === null) return;
  const hi = Number(range["hi"]);
  for (let from = Number(range["lo"]); from <= hi; from += PAGE) {
    const rows = db.all(
      `SELECT text FROM raw_lines WHERE id >= ? AND id < ? AND id <= ? AND session_id = ?
         AND (flags & ?) = 0 ORDER BY id`,
      [from, from + PAGE, hi, s.id, RAW_FLAG_OUTGOING],
    );
    if (rows.length > 0) yield rows.map((r) => `${String(r["text"])}\r\n`).join("");
  }
}

const iso = (ms: unknown): string => new Date(Number(ms)).toISOString();
const cell = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

function writeChunks(path: string, chunks: Iterable<string>): void {
  const fd = openSync(path, "wx");
  try {
    for (const c of chunks) writeSync(fd, c);
  } finally {
    closeSync(fd);
  }
}

/** A CSV file: the header, then the rows of each session in order. */
function writeCsv(
  path: string,
  header: string,
  sessions: readonly SessionSummary[],
  rows: (s: SessionSummary) => Iterable<string[]>,
): void {
  writeChunks(
    path,
    (function* () {
      yield `${header}\n`;
      for (const s of sessions) for (const r of rows(s)) yield `${r.join(",")}\n`;
    })(),
  );
}

function* triggerRows(db: SqlDriver, s: SessionSummary): Generator<string[]> {
  for (let after = -1; ;) {
    const rows = db.all(
      `SELECT seq, host_ts, gps_ms, multiplicity, channels, truncated FROM qn_triggers
       WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
      [s.id, after, PAGE],
    );
    if (rows.length === 0) return;
    for (const r of rows) {
      const edges = z.array(ChannelEdgeSchema).parse(JSON.parse(String(r["channels"])));
      yield [
        s.id,
        cell(r["seq"]),
        iso(r["host_ts"]),
        r["gps_ms"] === null ? "" : iso(r["gps_ms"]),
        cell(r["multiplicity"]),
        ...[0, 1, 2, 3].flatMap((ch) => {
          const e = edges.find((x) => x.channel === ch);
          return [cell(e?.reNs), cell(e?.feNs), cell(e?.totNs)];
        }),
        r["truncated"] === 1 ? "yes" : "no",
      ];
    }
    after = Number(rows[rows.length - 1]?.["seq"]);
  }
}

type ScalerRow = ReturnType<SqlDriver["all"]>[number];
/** null when not counted: a running total, or a row from before the column existed. */
const receivedOf = (r: ScalerRow): number | null =>
  r["received"] === null || r["received"] === undefined ? null : Number(r["received"]);

export interface ExportOptions {
  sessions: readonly SessionSummary[];
  /** Created when missing; refused when it already holds files (an export never overwrites). */
  outDir: string;
  triggers?: boolean;
  raw?: boolean;
}

/** Writes the files and returns their names. */
export function exportArchive(db: SqlDriver, o: ExportOptions): string[] {
  if (o.sessions.length === 0) throw new Error("no sessions to export");
  if (existsSync(o.outDir) && readdirSync(o.outDir).length > 0) {
    throw new Error(`${o.outDir} is not empty: choose another --out directory`);
  }
  mkdirSync(o.outDir, { recursive: true });
  const files: string[] = [];
  const file = (name: string): string => {
    files.push(name);
    return join(o.outDir, name);
  };

  const scalers = (id: string): ScalerRow[] =>
    db.all("SELECT * FROM qn_scalers WHERE session_id = ? ORDER BY start_ms", [id]);
  writeCsv(
    file("minutes.csv"),
    "minute_utc,session_id,coincidences,untimed,timing,pressure_mbar,temperature_c,orphans,daq_check",
    o.sessions.filter((s) => s.purpose === "science"),
    (s) => {
      const intervals = scalers(s.id).map((r) => ({
        startMs: Number(r["start_ms"]),
        endMs: Number(r["end_ms"]),
        s4: Number(r["s4"]),
        received: receivedOf(r),
      }));
      let from = 0;
      return db
        .all("SELECT * FROM qn_minutes WHERE session_id = ? ORDER BY ts", [s.id])
        .map((r) => {
          const ts = Number(r["ts"]);
          // Both lists are in time order: skip the intervals that ended before this minute.
          while (from < intervals.length && (intervals[from]?.endMs ?? 0) <= ts) from += 1;
          const near = intervals.slice(from, from + 10);
          return [
            iso(r["ts"]),
            s.id,
            cell(r["coincidences"]),
            cell(r["untimed"]),
            cell(r["timing"]),
            cell(r["pressure_mbar"]),
            cell(r["temperature_c"]),
            cell(r["orphans"]),
            checkMinute(ts, near),
          ];
        });
    },
  );
  writeCsv(
    file("scalers.csv"),
    "start_utc,end_utc,seconds,session_id,ch0,ch1,ch2,ch3,coincidences,interval_counts,events_received,daq_check",
    o.sessions,
    (s) =>
      scalers(s.id).map((r) => [
        iso(r["start_ms"]),
        iso(r["end_ms"]),
        ((Number(r["end_ms"]) - Number(r["start_ms"])) / 1000).toFixed(3),
        s.id,
        ...["s0", "s1", "s2", "s3", "s4"].map((k) => cell(r[k])),
        r["reset_before"] === 1 ? "yes" : "no",
        cell(receivedOf(r)),
        checkScalers(Number(r["s4"]), receivedOf(r)),
      ]),
  );
  if (o.triggers === true) {
    writeCsv(
      file("triggers.csv"),
      "session_id,seq,host_utc,gps_utc,multiplicity," +
        [0, 1, 2, 3]
          .flatMap((c) => ["re", "fe", "tot"].map((k) => `ch${String(c)}_${k}_ns`))
          .join(",") +
        ",truncated",
      o.sessions,
      (s) => triggerRows(db, s),
    );
  }
  if (o.raw === true) {
    for (const s of o.sessions) writeChunks(file(`raw-${s.id}.txt`), rawSessionText(db, s));
  }
  const calibrations = db
    .all("SELECT body, plateau FROM qn_calibrations ORDER BY device_id, version")
    .map((r) => ({
      calibration: v2.CalibrationSchema.parse(JSON.parse(String(r["body"]))),
      scan: PlateauDataSchema.parse(JSON.parse(String(r["plateau"]))),
    }));
  writeFileSync(
    file("sessions.json"),
    JSON.stringify({ exportedAt: Date.now(), sessions: o.sessions, calibrations }, null, 2) + "\n",
    { flag: "wx" },
  );
  return files;
}
