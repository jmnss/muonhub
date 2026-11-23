/**
 * Calibration records and plain-text presentation (spec 0093 FR4). A calibration changes future
 * settings only; it never rewrites past data (ADR-006). The plateau data that led to it is stored
 * next to it.
 */
import { v2 } from "@muonhub/shared";
import type { PlateauData, QnSessionConfig, QuarkNetStore } from "../store.js";
import type { OperatingPoint, PlateauPoint } from "./plateau.js";

export type Channel = 0 | 1 | 2 | 3;

export interface CalibrationChoice {
  kind: "threshold" | "hv";
  channel: Channel;
  /** mV for a threshold, V for a high voltage. */
  value: number;
  /** `suggested`: the assistant's suggestion was accepted; `manual`: the user overrode it. */
  origin: "suggested" | "manual";
  uncertainty?: number;
}

export interface BuildCalibrationInput {
  deviceId: string;
  version: number;
  authorUid: string;
  /** Epoch ms of creation. */
  createdAt: number;
  /** Epoch ms from which it applies (default: `createdAt`). */
  validFrom?: number;
  choices: readonly CalibrationChoice[];
  note?: string;
}

/** `thresholdCh0Mv` / `hvCh1V`: the parameter names of a QuarkNet calibration. */
export function parameterName(kind: CalibrationChoice["kind"], channel: Channel): string {
  return kind === "threshold" ? `thresholdCh${String(channel)}Mv` : `hvCh${String(channel)}V`;
}

/** Throws on an empty or duplicate choice, a non-finite value, or anything the schema rejects. */
export function buildCalibration(o: BuildCalibrationInput): v2.Calibration {
  if (o.choices.length === 0) throw new Error("a calibration needs at least one parameter");
  const parameters: Record<string, v2.CalibrationParameter> = {};
  for (const c of o.choices) {
    const name = parameterName(c.kind, c.channel);
    if (name in parameters) throw new Error(`duplicate parameter ${name}`);
    if (!Number.isFinite(c.value)) throw new Error(`${name} is not a finite number`);
    parameters[name] = {
      value: c.value,
      unit: c.kind === "threshold" ? "mV" : "V",
      origin: c.origin,
      ...(c.uncertainty === undefined ? {} : { uncertainty: c.uncertainty }),
      locked: false,
    };
  }
  return v2.CalibrationSchema.parse({
    schemaVersion: 2,
    deviceId: o.deviceId,
    version: o.version,
    validFrom: o.validFrom ?? o.createdAt,
    parameters,
    authorUid: o.authorUid,
    ...(o.note === undefined ? {} : { note: o.note }),
    createdAt: o.createdAt,
  });
}

/** The next free calibration version of a device (append-only: versions only grow). */
export function nextCalibrationVersion(store: QuarkNetStore, deviceId: string): number {
  return (store.latestCalibration(deviceId)?.version ?? 0) + 1;
}

/**
 * The session configuration that applies a stored calibration: its thresholds replace the current
 * ones (origin `calibration`). High voltages cannot be set by software: they come back as notes for
 * the person at the potentiometers. Throws when the calibration has no threshold at all.
 */
export function applyCalibrationToConfig(
  base: QnSessionConfig,
  calibration: v2.Calibration,
): { config: QnSessionConfig; applied: Record<string, number>; notes: string[] } {
  const thresholdsMv = { ...base.thresholdsMv };
  const applied: Record<string, number> = {};
  const notes: string[] = [];
  for (const [name, p] of Object.entries(calibration.parameters)) {
    const t = /^thresholdCh([0-3])Mv$/.exec(name);
    const hv = /^hvCh([0-3])V$/.exec(name);
    if (t !== null) {
      const ch = t[1] as "0" | "1" | "2" | "3";
      thresholdsMv[ch] = p.value;
      applied[ch] = p.value;
    } else if (hv !== null) {
      notes.push(
        `${name} = ${String(p.value)} V is not applied by software: set the channel ${String(hv[1])} potentiometer by hand and check it with the multimeter.`,
      );
    }
  }
  if (Object.keys(applied).length === 0) {
    throw new RangeError(
      `calibration version ${String(calibration.version)} has no thresholds to apply` +
        (notes.length > 0 ? ` (${notes.join(" ")})` : ""),
    );
  }
  return { config: { ...base, thresholdsMv, origin: "calibration" }, applied, notes };
}

export interface PlateauRecord {
  kind: "threshold" | "hv";
  points: readonly PlateauPoint[];
  suggestion: OperatingPoint | null;
}

/** Saves the calibration with the plateau data behind it (one append-only row). */
export function saveCalibrationResult(
  store: QuarkNetStore,
  calibration: v2.Calibration,
  plateau: PlateauRecord,
): void {
  store.saveCalibration(calibration, JSON.parse(JSON.stringify(plateau)) as PlateauData);
}

// ── plain text for the CLI ────────────────────────────────────────────────────────────────────

const pm = (v: number, s: number, digits = 1): string =>
  `${v.toFixed(digits)} ± ${s.toFixed(digits)}`;

/** A fixed-width table: x, seconds, singles per channel ± sigma (per min), coincidences ± sigma, accidentals. */
export function formatPointsTable(points: readonly PlateauPoint[]): string {
  const head = [
    "x",
    "seconds",
    "S0 /min",
    "S1 /min",
    "S2 /min",
    "S3 /min",
    "coinc /min",
    "accidental /min",
  ];
  const rows = points.map((p) => [
    String(p.x),
    p.seconds.toFixed(1),
    ...[0, 1, 2, 3].map((c) => pm(p.singlesPerMin[c] ?? 0, p.singlesSigmaPerMin[c] ?? 0)),
    pm(p.ratePerMin, p.sigmaPerMin),
    p.accidentalPerMin === undefined ? "-" : p.accidentalPerMin.toFixed(3),
  ]);
  const widths = head.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => [...(r[i] ?? "")].length)),
  );
  const line = (cells: string[]): string =>
    cells.map((c, i) => c.padStart(widths[i] ?? 0)).join("  ");
  return [line(head), ...rows.map(line)].join("\n");
}

/**
 * A text plot of the coincidence rate against x: one `*` per point, with a `|` +-1 sigma bar. Points are
 * sorted by x. No dependencies.
 */
export function asciiPlot(points: readonly PlateauPoint[], width = 60, height = 16): string {
  if (points.length === 0) return "(no points yet)";
  const sorted = [...points].sort((a, b) => a.x - b.x);
  const xmin = sorted[0]?.x ?? 0;
  const xmax = sorted[sorted.length - 1]?.x ?? 0;
  const ymax = Math.max(1e-9, ...sorted.map((p) => p.ratePerMin + p.sigmaPerMin));
  const grid: string[][] = Array.from({ length: height }, () => Array<string>(width).fill(" "));
  const col = (x: number): number =>
    xmax === xmin ? 0 : Math.round(((x - xmin) / (xmax - xmin)) * (width - 1));
  const row = (y: number): number =>
    Math.min(height - 1, Math.max(0, height - 1 - Math.round((y / ymax) * (height - 1))));
  for (const p of sorted) {
    const c = col(p.x);
    const hi = row(p.ratePerMin + p.sigmaPerMin);
    const lo = row(Math.max(0, p.ratePerMin - p.sigmaPerMin));
    for (let r = hi; r <= lo; r++) (grid[r] as string[])[c] = "|";
  }
  for (const p of sorted) (grid[row(p.ratePerMin)] as string[])[col(p.x)] = "*";
  const label = (r: number): string =>
    ((ymax * (height - 1 - r)) / (height - 1)).toFixed(0).padStart(6);
  const out = grid.map((g, r) => `${label(r)} |${g.join("")}`);
  out.push(`${" ".repeat(6)} +${"-".repeat(width)}`);
  out.push(
    `${" ".repeat(8)}${String(xmin)}${" ".repeat(Math.max(1, width - String(xmin).length - String(xmax).length))}${String(xmax)}`,
  );
  out.push("coincidences per minute against x (marker: value, bar: +-1 sigma)");
  return out.join("\n");
}
