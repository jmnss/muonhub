/**
 * QuarkNet CRMD 6000 line classifier and response parsers (spec 0093 FR2 "Responses").
 * Grammar observed on the LEOPARD board, firmware "Qnet2.5 Vers 1.12" (docs/science/SERIAL-FORMATS.md
 * section 6). Pure: no I/O. Absent values stay `undefined`; a malformed numeric field makes the whole
 * line `malformed`, never a partial response.
 */
import { z } from "zod";
import { parseHexCount } from "./commands.js";
import { decodeEventLine } from "./words.js";
import type { EventWords } from "./words.js";

/** A multi-line reply has no terminator: it ends after this much silence (`flushIdle`). */
export const REPLY_IDLE_MS = 300;

export type QnResponse =
  | { type: "scalers"; s: [number, number, number, number, number]; cpldTime?: number }
  | {
      type: "status";
      pressureMbar: number;
      temperatureC: number;
      ppsDelayMs: number;
      cpuVccMv: number;
      gpsUtc: string;
      gpsDate: string;
      gpsValid: boolean;
      satellites: number;
      ppsTime: number;
      codeVersion: string;
      serial: number;
      tmcRegs: number;
      controlRegs: number;
    }
  | { type: "thermometer"; temperatureC: number }
  | { type: "thresholds"; mv: [number, number, number, number] }
  | { type: "control"; c: [number, number, number, number] }
  | { type: "tmc"; t: [number, number, number, number] }
  | { type: "time"; text: string }
  | { type: "barometer"; calibrationMv: number; pressureMbar?: number }
  | {
      type: "gps";
      valid: boolean;
      satellites: number;
      altitudeM?: number;
      ppsDelayMs?: number;
      fpgaFreqHz?: number;
      dateTime?: string;
      latitudeText?: string;
      longitudeText?: string;
      latitude?: number;
      longitude?: number;
    }
  | { type: "text"; command: string; lines: string[] }
  | { type: "error"; command: string | null; text: string }
  /** The board's acknowledgement of a setting (`WC 00=13`, `WT 01=00`, `ST Enabled, ...`). */
  | { type: "ack"; command: string; text: string };

export type QnLine =
  | { kind: "event"; words: EventWords }
  | { kind: "response"; response: QnResponse }
  | { kind: "echo"; command: string }
  | { kind: "malformed"; reason: string; text: string };

const u32 = z.number().int().min(0).max(0xffffffff);
const byte = z.number().int().min(0).max(0xff);
const ScalersSchema = z.object({
  type: z.literal("scalers"),
  s: z.tuple([u32, u32, u32, u32, u32]),
  cpldTime: u32.optional(),
});
const ThresholdsSchema = z.object({
  type: z.literal("thresholds"),
  mv: z.tuple([
    z.number().int().min(0).max(4095),
    z.number().int().min(0).max(4095),
    z.number().int().min(0).max(4095),
    z.number().int().min(0).max(4095),
  ]),
});
const ControlSchema = z.object({
  type: z.literal("control"),
  c: z.tuple([byte, byte, byte, byte]),
});
const TmcSchema = z.object({ type: z.literal("tmc"), t: z.tuple([byte, byte, byte, byte]) });
const StatusSchema = z.object({
  type: z.literal("status"),
  pressureMbar: z.number().int().min(0).max(2000),
  temperatureC: z.number().min(-100).max(200),
  ppsDelayMs: z.number().int(),
  cpuVccMv: z.number().int().min(0).max(10000),
  gpsUtc: z.string().regex(/^\d{6}$/),
  gpsDate: z.string().regex(/^\d{6}$/),
  gpsValid: z.boolean(),
  satellites: z.number().int().min(0).max(99),
  ppsTime: u32,
  codeVersion: z.string().regex(/^\d\.\d\d$/),
  serial: z.number().int().min(0),
  tmcRegs: u32,
  controlRegs: u32,
});
const BarometerSchema = z.object({
  type: z.literal("barometer"),
  calibrationMv: z.number().int().min(0).max(4095),
});

class FieldError extends Error {}

function hex(word: string): number {
  try {
    return parseHexCount(word);
  } catch {
    throw new FieldError(`bad hex field ${JSON.stringify(word)}`);
  }
}

function dec(word: string, re = /^[+-]?\d+$/): number {
  if (!re.test(word)) throw new FieldError(`bad decimal field ${JSON.stringify(word)}`);
  return Number(word);
}

/** Splits `K0=v K1=v ...` into values, requiring exactly the given keys in order. */
function labelled(tokens: string[], keys: readonly string[]): string[] {
  if (tokens.length !== keys.length) {
    throw new FieldError(`expected ${String(keys.length)} fields, got ${String(tokens.length)}`);
  }
  return tokens.map((t, i) => {
    const prefix = `${keys[i] as string}=`;
    if (!t.startsWith(prefix)) throw new FieldError(`expected ${prefix}...`);
    return t.slice(prefix.length);
  });
}

function validate<T extends QnResponse>(schema: z.ZodType<unknown>, value: T): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new FieldError(parsed.error.issues[0]?.message ?? "invalid value");
  return value;
}

function parseDs(rest: string[]): QnResponse {
  if (rest[0]?.startsWith("S0=")) {
    const v = labelled(rest, ["S0", "S1", "S2", "S3", "S4", "S5"]).map(hex) as number[];
    return validate(ScalersSchema, {
      type: "scalers",
      s: [v[0], v[1], v[2], v[3], v[4]] as [number, number, number, number, number],
      cpldTime: v[5] as number,
    });
  }
  if (rest.length !== 5) throw new FieldError("DS needs 5 counters");
  const v = rest.map(hex);
  return validate(ScalersSchema, {
    type: "scalers",
    s: v as [number, number, number, number, number],
  });
}

function parseSt(f: string[]): QnResponse {
  if (f.length !== 13) throw new FieldError(`ST needs 13 fields, got ${String(f.length)}`);
  const [p, t, pps, vcc, utc, date, valid, sats, ppsTime, ver, serial, tmc, ctl] = f as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (valid !== "A" && valid !== "V") throw new FieldError("GPS validity must be A or V");
  if (!/^\d{3}$/.test(ver)) throw new FieldError("code version must be 3 digits");
  return validate(StatusSchema, {
    type: "status",
    pressureMbar: dec(p, /^\d+$/),
    temperatureC: dec(t, /^[+-]\d+$/) / 10,
    ppsDelayMs: dec(pps),
    cpuVccMv: dec(vcc, /^\d+$/),
    gpsUtc: utc,
    gpsDate: date,
    gpsValid: valid === "A",
    satellites: dec(sats, /^\d{1,2}$/),
    ppsTime: hex(ppsTime),
    codeVersion: `${ver.slice(0, 1)}.${ver.slice(1)}`,
    serial: dec(serial, /^\d+$/),
    tmcRegs: hex(tmc),
    controlRegs: hex(ctl),
  });
}

function parseResponse(text: string): QnResponse | null {
  const tokens = text.split(/\s+/);
  const word = (tokens[0] as string).toUpperCase();
  const rest = tokens.slice(1);
  switch (word) {
    case "DS":
      return parseDs(rest);
    case "ST":
      return parseSt(rest);
    case "TH": {
      const [v] = labelled(rest, ["TH"]);
      return { type: "thermometer", temperatureC: dec(v as string, /^[+-]?\d+(\.\d+)?$/) };
    }
    case "TL": {
      const v = labelled(rest, ["L0", "L1", "L2", "L3"]).map((x) => dec(x, /^\d+$/));
      return validate(ThresholdsSchema, {
        type: "thresholds",
        mv: v as [number, number, number, number],
      });
    }
    case "DC": {
      const v = labelled(rest, ["C0", "C1", "C2", "C3"]).map(hex);
      return validate(ControlSchema, { type: "control", c: v as [number, number, number, number] });
    }
    case "DT": {
      const v = labelled(rest, ["T0", "T1", "T2", "T3"]).map(hex);
      return validate(TmcSchema, { type: "tmc", t: v as [number, number, number, number] });
    }
    case "TI": {
      const body = text.slice(2).trim();
      if (!/^\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(body)) throw new FieldError("bad TI time");
      return { type: "time", text: body };
    }
    case "BA": {
      if (rest.length !== 1) return null;
      return validate(BarometerSchema, {
        type: "barometer",
        calibrationMv: dec(rest[0] as string, /^\d+$/),
      });
    }
    default:
      return null;
  }
}

export function classifyLine(text: string, lastCommand: string | null): QnLine {
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "malformed", reason: "empty line", text };
  const words = decodeEventLine(text);
  if (words) return { kind: "event", words };
  if (lastCommand !== null && trimmed.toLowerCase() === lastCommand.trim().toLowerCase()) {
    return { kind: "echo", command: lastCommand.trim() };
  }
  if (trimmed === "Syntax Err?") {
    return {
      kind: "response",
      response: {
        type: "error",
        command: lastCommand === null ? null : lastCommand.trim(),
        text: trimmed,
      },
    };
  }
  const ack =
    /^(WC|WT) [0-9A-F]{1,2}=[0-9A-F]{1,2}$/i.exec(trimmed) ??
    /^(ST) (Enabled|Disabled)\b/i.exec(trimmed);
  if (ack) {
    return {
      kind: "response",
      response: { type: "ack", command: (ack[1] as string).toUpperCase(), text: trimmed },
    };
  }
  try {
    const response = parseResponse(trimmed);
    if (response) return { kind: "response", response };
  } catch (e) {
    if (e instanceof FieldError) return { kind: "malformed", reason: e.message, text };
    throw e;
  }
  return { kind: "malformed", reason: "unrecognised line", text };
}

export interface ControlDecoded {
  /** Bits 3-0 of C0: enabled channels (bit n = channel n), ascending. */
  channels: number[];
  /** Coincidence fold, from C0 bits 5-4 (`fold - 1`). */
  fold: number;
  /** Gate width: `C2` low byte + `C3` high byte, 10 ns per count (so C3 is 2.56 us per count). */
  gateNs: number;
}

export function decodeControl(c: readonly [number, number, number, number]): ControlDecoded {
  const channels = [0, 1, 2, 3].filter((n) => (c[0] & (1 << n)) !== 0);
  return { channels, fold: ((c[0] >> 4) & 0x3) + 1, gateNs: (c[2] + c[3] * 256) * 10 };
}

const MULTI_LINE_COMMANDS: ReadonlySet<string> = new Set([
  "DG",
  "V1",
  "V2",
  "V3",
  "H1",
  "HE",
  "HS",
  "HT",
  "HB",
]);

function signedCoordinate(text: string, positive: string, negative: string): number | undefined {
  const m = /^(\d{1,3}):(\d{2}(?:\.\d+)?) ([NSEW])$/.exec(text);
  if (!m) return undefined;
  const hemi = m[3] as string;
  if (hemi !== positive && hemi !== negative) return undefined;
  const value = Number(m[1]) + Number(m[2]) / 60;
  return value === 0 || hemi === positive ? value : -value;
}

function parseGps(lines: readonly string[]): QnResponse | null {
  const field = (label: string): string | undefined => {
    for (const l of lines) {
      const m = new RegExp(`^\\s*${label}\\s*(.*?)\\s*$`).exec(l);
      if (m) return m[1];
    }
    return undefined;
  };
  const status = /^([AV])\b/.exec(field("Status:") ?? "");
  const sats = /^(\d{1,2})$/.exec(field("Sats used:") ?? "");
  if (!status || !sats) return null;
  const out: Extract<QnResponse, { type: "gps" }> = {
    type: "gps",
    valid: status[1] === "A",
    satellites: Number(sats[1]),
  };
  const alt = /^(-?\d+(?:\.\d+)?)m$/.exec(field("Altitude:") ?? "");
  if (alt) out.altitudeM = Number(alt[1]);
  const pps = /^([+-]\d+) msec/.exec(field("PPS delay:") ?? "");
  if (pps) out.ppsDelayMs = Number(pps[1]);
  const freq = /^(\d+) Hz/.exec(field("FPGA freq:") ?? "");
  if (freq) out.fpgaFreqHz = Number(freq[1]);
  const dt = field("Date\\+Time:");
  if (dt) out.dateTime = dt;
  const lat = field("Latitude:");
  if (lat) {
    out.latitudeText = lat;
    const v = signedCoordinate(lat, "N", "S");
    if (v !== undefined) out.latitude = v;
  }
  const lon = field("Longitude:");
  if (lon) {
    out.longitudeText = lon;
    const v = signedCoordinate(lon, "E", "W");
    if (v !== undefined) out.longitude = v;
  }
  return out;
}

/**
 * Groups multi-line replies, which have no terminator. A reply ends at the next echo, the next
 * event line, a new response, or `flushIdle()` (the owner calls it after `REPLY_IDLE_MS` of
 * silence). Event lines are never consumed: the caller still handles them as `event`.
 */
export class ResponseCollector {
  private command: string | null = null;
  private lines: string[] = [];
  private barometer: { calibrationMv: number } | null = null;

  /** True while a multi-line reply (or a `BA` reply) is open. */
  get active(): boolean {
    return this.command !== null || this.barometer !== null;
  }

  feed(line: QnLine): QnResponse[] {
    switch (line.kind) {
      case "malformed":
        if (this.active) this.lines.push(line.text);
        return [];
      case "event":
        return this.end();
      case "echo": {
        const cmd = line.command.toUpperCase();
        // The board can echo a command twice (observed for DG); a repeat before any reply line is not a new reply.
        if (this.command === cmd && this.lines.length === 0) return [];
        const out = this.end();
        if (MULTI_LINE_COMMANDS.has(cmd)) this.command = cmd;
        return out;
      }
      case "response": {
        const out = this.end();
        if (line.response.type === "barometer") {
          this.barometer = { calibrationMv: line.response.calibrationMv };
          return out;
        }
        return [...out, line.response];
      }
    }
  }

  /** Ends the open reply because the board went quiet. */
  flushIdle(): QnResponse[] {
    return this.end();
  }

  private end(): QnResponse[] {
    const out: QnResponse[] = [];
    if (this.barometer) {
      const m = /mBar now reads\s*=\s*(\d+(?:\.\d+)?)/.exec(this.lines.join("\n"));
      out.push(
        m
          ? {
              type: "barometer",
              calibrationMv: this.barometer.calibrationMv,
              pressureMbar: Number(m[1]),
            }
          : { type: "barometer", calibrationMv: this.barometer.calibrationMv },
      );
    } else if (this.command !== null) {
      out.push({ type: "text", command: this.command, lines: this.lines });
      if (this.command === "DG") {
        const gps = parseGps(this.lines);
        if (gps) out.push(gps);
      }
    }
    this.command = null;
    this.barometer = null;
    this.lines = [];
    return out;
  }
}
