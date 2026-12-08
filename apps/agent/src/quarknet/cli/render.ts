/**
 * Plain-text rendering for the QuarkNet CLI (spec 0093 FR4). Pure functions: no I/O, no colours,
 * plain English and ASCII tables (the "±" sign is the only non-ASCII character, as in the plots).
 */
import type { v2 } from "@muonhub/shared";
import type { QnScalerReading, QnStatus } from "../agent.js";
import type { SessionSummary } from "../archive.js";
import type { QnMinute } from "../store.js";
import { parseVoltageInput, HV_RANGE_V } from "../calibration/input.js";
import type { OperatingPoint, PlateauPoint } from "../calibration/plateau.js";
import type { ThresholdSuggestion } from "../calibration/threshold.js";
import type { ConsoleResult } from "../ops.js";
import type { QnResponse } from "../responses.js";

const hex8 = (n: number): string => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
const pm = (v: number, s: number, digits = 1): string =>
  `${v.toFixed(digits)} ± ${s.toFixed(digits)}`;
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** A fixed-width table; `left` lists the column indexes aligned left (the others align right). */
function table(head: string[], rows: string[][], left: readonly number[] = [0]): string {
  const widths = head.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => [...(r[i] ?? "")].length)),
  );
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => (left.includes(i) ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

const COUNTER_NAMES = ["S0", "S1", "S2", "S3", "S4"] as const;

/** The command the CLI shows for everything it sends on the user's behalf (spec FR4). */
export const commandLine = (text: string): string => `> ${text}`;

export function renderStatus(s: QnStatus): string {
  const out: string[] = [];
  out.push(`Connection: ${s.connection}; agent phase: ${s.phase}`);
  if (s.session === null) {
    out.push("No session is running (the board is not configured yet).");
  } else {
    const c = s.session.config;
    out.push(
      `Session: ${s.session.purpose} (id ${s.session.id}), started ${iso(s.session.startedAt)}`,
    );
    out.push(
      `Config: channels ${[...c.activeChannels].sort((a, b) => a - b).join(", ")}; ${String(c.fold)}-fold coincidence; ` +
        `gate ${String(c.gateTicks * 10)} ns (${String(c.gateTicks)} ticks of 10 ns); ` +
        `status line every ${String(c.statusIntervalMin)} min; origin ${c.origin}`,
    );
    out.push(
      "Thresholds: " +
        [...c.activeChannels]
          .sort((a, b) => a - b)
          .map(
            (ch) =>
              `ch${String(ch)} ${String(c.thresholdsMv[String(ch) as "0" | "1" | "2" | "3"])} mV`,
          )
          .join(", "),
    );
  }
  out.push(
    s.clock.hz === null
      ? "Clock: not measured yet"
      : `Clock: ${s.clock.hz.toFixed(0)} Hz (CPLD, measured from the 1PPS words)`,
  );
  out.push(
    `GPS: ${s.gps.valid === null ? "unknown" : s.gps.valid ? "valid" : "not valid"}, ` +
      `${s.gps.satellites === null ? "unknown number of" : String(s.gps.satellites)} satellites` +
      (s.timing.reason === null ? "" : ` (${s.timing.reason})`),
  );
  const ls = s.lastScalers;
  if (ls === null) {
    out.push("No scaler line has arrived yet.");
  } else {
    const minutes = (ls.interval.endMs - ls.interval.startMs) / 60_000;
    out.push(
      `Last scaler interval: ${iso(ls.interval.startMs)} to ${iso(ls.interval.endMs)} ` +
        `(${(minutes * 60).toFixed(1)} s)` +
        (ls.ratesPerMin === null ? ", running totals (no reset before it: no rates)" : ""),
    );
    const rows = COUNTER_NAMES.map((name, i) => [
      name,
      String(ls.interval.s[i] ?? 0),
      ls.ratesPerMin === null ? "-" : pm(ls.ratesPerMin[i] ?? 0, ls.sigmaPerMin?.[i] ?? 0),
    ]);
    out.push(table(["counter", "counts", "rate per minute ± sqrt(N)/T"], rows, [0]));
  }
  out.push(
    s.lastError === null
      ? "Last error: none"
      : `Last error: ${s.lastError.code}: ${s.lastError.message} (${iso(s.lastError.at)})`,
  );
  out.push(
    `Triggers stored: ${String(s.triggers)}; gaps ${String(s.gapMinutes)}, late ${String(s.lateItems)}, ` +
      `orphans ${String(s.orphanLines)}, malformed ${String(s.malformedLines)}, ` +
      `raw lines lost ${String(s.rawLinesLost)}, counter anomalies ${String(s.counterAnomalies)}`,
  );
  return out.join("\n");
}

/** One `RB ... DS` measurement: counts in hex and decimal, rates per minute, accidentals, both intervals. */
export function renderScalerPoint(p: PlateauPoint): string {
  const rows = COUNTER_NAMES.map((name, i) => {
    const n = i < 4 ? (p.singles[i] ?? 0) : p.coincidences;
    const rate = i < 4 ? (p.singlesPerMin[i] ?? 0) : p.ratePerMin;
    const sigma = i < 4 ? (p.singlesSigmaPerMin[i] ?? 0) : p.sigmaPerMin;
    return [name, hex8(n), String(n), pm(rate, sigma)];
  });
  const out = [table(["counter", "hex", "counts", "rate per minute ± sqrt(N)/T"], rows, [0])];
  out.push(
    p.accidentalPerMin === undefined
      ? "Expected accidental coincidences (2 tau sum R_i R_j): not available"
      : `Expected accidental coincidences (2 tau sum R_i R_j): ${p.accidentalPerMin.toFixed(3)} per minute`,
  );
  out.push(
    `Interval used for the rates (${p.interval.source === "cpld" ? "board clock" : "host clock"}): ${p.seconds.toFixed(2)} s`,
  );
  out.push(
    `Interval by host time (RB to the last DS reply): ${p.interval.hostSeconds.toFixed(2)} s`,
  );
  out.push(
    p.interval.cpldSeconds === undefined
      ? "Interval by the board's CPLD S5 counter: not available"
      : `Interval by the board's CPLD S5 counter (between the two DS replies): ${p.interval.cpldSeconds.toFixed(2)} s`,
  );
  for (const w of p.warnings) out.push(`Warning: ${w}`);
  return out.join("\n");
}

/** A board reply as text (counters in hex and decimal, as on the board). */
export function renderResponse(r: QnResponse | null): string {
  if (r === null) return "(no reply expected)";
  switch (r.type) {
    case "scalers":
      return (
        "scalers: " +
        r.s.map((v, i) => `S${String(i)} ${hex8(v)} (${String(v)})`).join(", ") +
        (r.cpldTime === undefined ? "" : `, S5 ${hex8(r.cpldTime)} (${String(r.cpldTime)})`)
      );
    case "thresholds":
      return `thresholds: ${r.mv.map((v, i) => `ch${String(i)} ${String(v)} mV`).join(", ")}`;
    case "control":
      return `control registers: ${r.c.map((v, i) => `C${String(i)}=${v.toString(16).toUpperCase().padStart(2, "0")}`).join(" ")}`;
    case "tmc":
      return `TMC registers: ${r.t.map((v, i) => `T${String(i)}=${v.toString(16).toUpperCase().padStart(2, "0")}`).join(" ")}`;
    case "thermometer":
      return `temperature: ${r.temperatureC} C`;
    case "time":
      return `time: ${r.text}`;
    case "text":
      return r.lines.join("\n");
    case "error":
      return `board error${r.command === null ? "" : ` for ${r.command}`}: ${r.text}`;
    default:
      return JSON.stringify(r);
  }
}

/** A console exchange: every command sent, the reply, and the note when it started a new session. */
export function renderConsoleResult(r: ConsoleResult): string {
  const out = r.commands.map(commandLine);
  out.push(renderResponse(r.response));
  if (r.newSession !== null) out.push(`(new session: ${r.newSession})`);
  return out.join("\n");
}

// ── HV plateau prompt ──────────────────────────────────────────────────────────────────────────

export type HvPromptInput =
  | { kind: "undo" }
  | { kind: "done" }
  | { kind: "voltage"; volts: number }
  | { kind: "error"; reason: string };

/** What the person typed at the HV prompt: `u`, `d`, or a voltage (never a bad one turned into 0). */
export function parseHvPrompt(input: string): HvPromptInput {
  const s = input.trim().toLowerCase();
  if (s === "u" || s === "undo") return { kind: "undo" };
  if (s === "d" || s === "done") return { kind: "done" };
  const v = parseVoltageInput(input);
  return v.ok ? { kind: "voltage", volts: v.volts } : { kind: "error", reason: v.reason };
}

export const HV_PROMPT = (channel: number): string =>
  `Set channel ${String(channel)}'s potentiometer, measure the voltage, type it (e.g. 0.85, 0,85, 850 mV); 'u' undo last, 'd' done: `;

export function renderHvInstructions(channel: number, reference: number, seconds: number): string {
  return [
    `High-voltage plateau of channel ${String(channel)}, with channel ${String(reference)} as the trigger (reference) counter.`,
    "",
    "Procedure (from the QuarkNet manual):",
    `  1. Keep the reference counter (channel ${String(reference)}) constant at 0.7 to 0.9 V.`,
    `  2. Vary the tested counter (channel ${String(channel)}) from ${String(HV_RANGE_V.min)} to ${String(HV_RANGE_V.max)} V in steps of 0.1 V.`,
    "  3. Measure each voltage at the power distribution box with a multimeter, and type what it reads.",
    `  4. Each point counts for ${String(seconds)} s. Aim for the first point where the coincidence rate stops rising.`,
    "The board's own configuration is restored when you finish. Ctrl-C aborts the point being measured.",
  ].join("\n");
}

export function renderSuggestion(op: OperatingPoint | null, unit: string): string {
  if (op === null) {
    return "No plateau found yet: it needs at least 0.2 V of flat curve (fitted slope, with its uncertainty, below 5 % per 0.1 V) and no higher point above it. If the coincidences are still rising, measure at higher voltages.";
  }
  const r = (v: number): string => String(Number(v.toPrecision(6)));
  return (
    `Suggested operating point: ${r(op.x)} ${unit} (resolution ± ${r(op.uncertainty)} ${unit}).\n` +
    `Why: ${op.reason}`
  );
}

/** A threshold scan's suggestion (the singles noise kink, not the coincidence plateau). */
export function renderThresholdSuggestion(s: ThresholdSuggestion): string {
  if (s.x === null) return `No threshold suggestion. ${s.reason}`;
  const r = (v: number): string => String(Number(v.toPrecision(6)));
  const out = [
    `Suggested threshold: ${r(s.x)} mV (resolution ± ${r(s.uncertainty ?? 0)} mV), one step above the kink of the singles curve.`,
    `Why: ${s.reason}`,
    ...s.warnings.map((w) => `  warning: ${w}`),
  ];
  return out.join("\n");
}

export function renderCalibrations(list: readonly v2.Calibration[]): string {
  if (list.length === 0) return "No calibrations are stored for this device.";
  const rows = list.map((c) => {
    const ps = Object.entries(c.parameters);
    const thresholds = ps
      .map(([n, p]) => ({ m: /^thresholdCh([0-3])Mv$/.exec(n), p }))
      .filter((x) => x.m !== null)
      .map((x) => `ch${x.m?.[1] ?? "?"} ${String(x.p.value)} mV`)
      .join(", ");
    const hv = ps
      .map(([n, p]) => ({ m: /^hvCh([0-3])V$/.exec(n), p }))
      .filter((x) => x.m !== null)
      .map((x) => `ch${x.m?.[1] ?? "?"} ${String(x.p.value)} V`)
      .join(", ");
    const origins = [...new Set(ps.map(([, p]) => p.origin))].join(", ");
    return [String(c.version), iso(c.validFrom), thresholds || "-", hv || "-", origins || "-"];
  });
  return table(["version", "valid from", "thresholds", "HV", "origin"], rows, [1, 2, 3, 4]);
}

// ── recording ─────────────────────────────────────────────────────────────────────────────────

/** One line per recorded minute: coincidences ± sqrt(N), the latest singles rates, environment. */
export function renderMinute(
  m: QnMinute,
  scalers: QnScalerReading | null,
  channels: readonly number[],
): string {
  const parts = [
    `${new Date(m.ts).toISOString().slice(0, 16)}Z`,
    `coincidences ${String(m.coincidences)} ± ${Math.sqrt(m.coincidences).toFixed(1)}`,
  ];
  const rates = scalers?.ratesPerMin ?? null;
  if (rates !== null) {
    parts.push(
      "singles/min " +
        [...channels]
          .sort((a, b) => a - b)
          .map((c) => `Ch${String(c)} ${(rates[c] ?? 0).toFixed(0)}`)
          .join(" "),
    );
  }
  if (m.pressureMbar !== undefined) parts.push(`${m.pressureMbar.toFixed(0)} mbar`);
  if (m.temperatureC !== undefined) parts.push(`${m.temperatureC.toFixed(1)} C`);
  return parts.join("  ");
}

const meanRate = (minutes: number, n: number): string =>
  minutes === 0 ? "-" : pm(n / minutes, Math.sqrt(n) / minutes, 2);

export function renderRecordSummary(minutes: number, coincidences: number): string {
  return (
    `Recorded ${String(minutes)} complete minutes, ${String(coincidences)} coincidences` +
    (minutes === 0 ? "." : `: ${meanRate(minutes, coincidences)} per minute (statistical).`) +
    "\nSee it with `sessions`; write it to files with `export`."
  );
}

export function renderSessions(list: readonly SessionSummary[], now: number): string {
  return table(
    [
      "session",
      "purpose",
      "start (UTC)",
      "hours",
      "minutes",
      "coincidences",
      "per minute",
      "ended",
    ],
    list.map((s) => [
      s.id.slice(0, 8),
      s.purpose,
      iso(s.startedAt),
      (((s.endedAt ?? now) - s.startedAt) / 3_600_000).toFixed(2),
      String(s.minutes),
      String(s.coincidences),
      meanRate(s.minutes, s.coincidences),
      s.endedAt === null ? "still open" : (s.endReason ?? ""),
    ]),
    [0, 1, 2, 7],
  );
}
