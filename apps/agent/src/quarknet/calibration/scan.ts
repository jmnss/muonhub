/**
 * Calibration measurements (spec 0093 FR4): the threshold scan, the high-voltage plateau session
 * and the measurement point they share. Everything goes through the agent's command queue
 * (`agent.controller.send`) and `agent.reconfigure`, so every command is in the raw layer and the
 * event log, and a calibration run is its own session (purpose `calibration`).
 *
 * ## A measurement point (real-board method, docs/science/SERIAL-FORMATS.md section 6)
 *     RB            reset the scalers (the board answers nothing; the echo settles)
 *     DS            first read: S5 (CPLD time) at the start of the cross-check
 *     ... wait `seconds` ...
 *     DS            counts since the reset, S5 again
 * The interval is the BOARD's time (maintainer's decision, 2026-11-23): (S5 end - S5 start) mod
 * 2^32 at 25 MHz between the two `DS` replies, plus the short stretch from just before `RB` to the
 * first `DS` reply, which the board does not time and the host does (a few hundred ms; the counts
 * start at `RB`). The host time over the same two `DS` replies is the cross-check: when they
 * disagree by more than 1 % a warning is recorded and the board's time is still used. The CPLD
 * counter wraps every 171.8 s, so for longer points, or without a valid S5, the interval falls back
 * to the host time from `RB` to the last `DS` reply, with a warning (never guessed). Rates are per
 * minute, sigma = sqrt(N) / T.
 *
 * ## Discarded points
 * A point is discarded, reported, and never plotted when, while it ran: the session ended or a
 * new one started (board reset, USB replug, reconnect, console command), a periodic `ST` report
 * arrived while `RB` was being sent, the counters were reset at a display whose counts could not be
 * read (an `ST` without its `DS`, or the reverse), a command timed out or was rejected, the
 * counters went backwards, or the run was aborted. A periodic `ST` report that arrives inside the
 * point, after `RB`, is not a discard: under `ST 3` its counts (since `RB`) are added to the final
 * `DS` (calibration sessions set a long `ST` interval, but the LEOPARD board still sent them). The
 * threshold scan STOPS at the first discarded point: after a reset the board's thresholds are not
 * what the scan believes, and measuring on would plot a curve that was never measured. Points
 * taken so far are kept. The restore of the previous configuration is always attempted.
 */
import { accidentalRate, gateWidthSeconds } from "@muonhub/physics";
import type { QuarkNetAgent } from "../agent.js";
import { formatTlCommand, gateWidthNs } from "../commands.js";
import type { QnSessionConfig } from "../store.js";
import { parseVoltageInput } from "./input.js";
import { suggestOperatingPoint, type OperatingPoint, type PlateauPoint } from "./plateau.js";
import type { PlateauData } from "../store.js";

type Channel = 0 | 1 | 2 | 3;
type Purpose = "science" | "calibration";

/** What the engine uses of the agent (nothing else is touched). */
export type CalibrationAgent = Pick<
  QuarkNetAgent,
  "controller" | "store" | "reconfigure" | "status" | "onEvent"
>;

export interface TimeOptions {
  /** Host clock in ms (default `Date.now`). */
  now?: () => number;
  /** Waits `ms`; rejects when `signal` aborts (default: an abortable `setTimeout`). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** CPLD clock of the CRMD 6000 (measured from the 1PPS counter, SERIAL-FORMATS section 6). */
export const CPLD_HZ = 25e6;
const CPLD_WRAP_S = 2 ** 32 / CPLD_HZ;
/** Host and CPLD intervals that differ by more than this fraction raise a warning. */
export const INTERVAL_TOLERANCE = 0.01;
/** `ST 3 <n>` interval of calibration sessions: longer than any point, so no periodic reset. */
export const CALIBRATION_STATUS_INTERVAL_MIN = 255;
export const DEFAULT_HV_SECONDS = 120;
export const MAX_SCAN_POINTS = 500;
const METHOD_CPLD =
  "board CPLD S5 time between the DS replies plus host time from RB to the first DS reply (host time cross-check)";
const METHOD_HOST = "host time from RB to the last DS reply (board CPLD time not usable)";

export class PointDiscardedError extends Error {
  constructor(
    readonly x: number,
    readonly reason: string,
  ) {
    super(`point at ${String(x)} discarded: ${reason}`);
    this.name = "PointDiscardedError";
  }
}

export interface DiscardedPoint {
  x: number;
  reason: string;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ── one measurement point ──────────────────────────────────────────────────────────────────────

export interface MeasureOptions extends TimeOptions {
  seconds: number;
  signal?: AbortSignal;
}

/**
 * RB, wait, DS in the agent's current session (which must be a calibration session; the callers
 * arrange that). Throws `PointDiscardedError` for anything that makes the counts untrustworthy.
 */
export async function measurePoint(
  agent: CalibrationAgent,
  x: number,
  o: MeasureOptions,
): Promise<PlateauPoint> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const discard = (reason: string): PointDiscardedError => new PointDiscardedError(x, reason);
  const start = agent.status().session;
  if (start === null) throw discard("no session is running (the board is not configured)");
  if (!(o.seconds > 0) || !Number.isFinite(o.seconds)) {
    throw new RangeError("seconds must be a positive number");
  }
  let interference: string | null = null;
  // `ST 3` resets the counters at each display; the board may still send one inside a point (the
  // LEOPARD board did although `ST 3 255` was acknowledged). Its DS counts cover RB → that display,
  // so they are added to the final DS instead of discarding the point.
  // Only displays whose ST arrived after `RB` was sent count: a pair whose ST came earlier covers
  // time before the reset, and an ST while `RB` is in flight is ambiguous (discard).
  const carried = [0, 0, 0, 0, 0];
  let resets = 0;
  let stSeen = 0;
  let rbSent = false;
  const off = agent.onEvent((e) => {
    if (interference !== null) return;
    if (e.kind === "status-report") {
      if (e.sessionId !== start.id || !e.resets) return;
      if (!rbSent)
        interference = "a periodic ST report arrived while the counters were being reset (RB)";
      else stSeen++;
      return;
    }
    if (e.kind === "unpaired-scalers") {
      if (e.sessionId === start.id && rbSent) {
        interference =
          "the board reset its counters at a periodic display whose counts could not be read (ST and DS lines did not pair)";
      }
      return;
    }
    if (e.kind === "scalers" && e.sessionId === start.id && e.interval.source === "ST") {
      if (stSeen > resets) {
        e.interval.s.forEach((v, i) => (carried[i] = (carried[i] ?? 0) + v));
        resets++;
      }
      return;
    }
    if (e.kind === "session-end") {
      interference = `the session ended (${e.reason}): board reset, reconnect or a console command`;
    } else if (e.kind === "session-start" && e.session.id !== start.id) {
      interference = "a new session started (board reset or reconnect)";
    } else if (e.kind === "scalers") {
      interference = "an unexpected scaler report arrived during the point";
    } else if (e.kind === "error") {
      interference = `agent error: ${e.error.message}`;
    }
  });
  try {
    const hostStart = now();
    await agent.controller.send("RB");
    rbSent = true;
    const first = await agent.controller.send("DS");
    const hostFirstDs = now();
    try {
      await sleep(o.seconds * 1000, o.signal);
    } catch {
      throw discard("the run was aborted during the measurement");
    }
    const last = await agent.controller.send("DS");
    const hostEnd = now();
    if (interference !== null) throw discard(interference);
    const cur = agent.status().session;
    if (cur?.id !== start.id) throw discard("the session changed during the point");
    if (o.signal?.aborted === true) throw discard("the run was aborted during the measurement");
    if (last?.type !== "scalers") throw discard("the board did not answer DS with the scalers");
    if (stSeen > resets) {
      throw discard(
        "the board reset its counters at a periodic display whose counts could not be read (its DS line never arrived)",
      );
    }
    if (resets === 0 && first?.type === "scalers" && first.s.some((v, i) => (last.s[i] ?? 0) < v)) {
      throw discard("the counters went backwards (board reset)");
    }
    const total = { ...last, s: last.s.map((v, i) => v + (carried[i] ?? 0)) };
    const point = buildPoint(
      x,
      o.seconds,
      start.config,
      total,
      first,
      hostStart,
      hostFirstDs,
      hostEnd,
    );
    if (resets > 0) {
      point.warnings.push(
        `${String(resets)} periodic ST report(s) reset the counters during the point; their counts were added`,
      );
    }
    return point;
  } catch (e) {
    if (e instanceof PointDiscardedError || e instanceof RangeError) throw e;
    throw discard(errorText(e));
  } finally {
    off();
  }
}

type Scalers = { s: readonly number[]; cpldTime?: number };

function buildPoint(
  x: number,
  requested: number,
  config: QnSessionConfig,
  last: Scalers,
  first: { type: string; s?: readonly number[]; cpldTime?: number } | null,
  hostStart: number,
  hostFirstDs: number,
  hostEnd: number,
): PlateauPoint {
  const hostSeconds = (hostEnd - hostStart) / 1000;
  if (!(hostSeconds > 0)) throw new PointDiscardedError(x, "the host clock did not advance");
  const warnings: string[] = [];
  let cpldSeconds: number | undefined;
  const leadSeconds = (hostFirstDs - hostStart) / 1000;
  if (last.cpldTime !== undefined && first?.cpldTime !== undefined) {
    const between = (hostEnd - hostFirstDs) / 1000;
    if (between > CPLD_WRAP_S * 0.99) {
      warnings.push(
        `the board's CPLD time is not used: its 32-bit counter wraps every ${CPLD_WRAP_S.toFixed(1)} s; the interval is the host time`,
      );
    } else {
      const ticks = (((last.cpldTime - first.cpldTime) % 2 ** 32) + 2 ** 32) % 2 ** 32;
      cpldSeconds = ticks / CPLD_HZ;
      if (!(cpldSeconds > 0)) {
        warnings.push("the board's CPLD time did not advance; the interval is the host time");
        cpldSeconds = undefined;
      } else if (Math.abs(cpldSeconds - between) / between > INTERVAL_TOLERANCE) {
        warnings.push(
          `CPLD interval ${cpldSeconds.toFixed(2)} s and host interval ${between.toFixed(2)} s ` +
            `disagree by more than ${String(INTERVAL_TOLERANCE * 100)} %; the board's time is used`,
        );
      }
    }
  } else {
    warnings.push("CPLD time (S5) was not available; the interval is the host time only");
  }
  const useCpld = cpldSeconds !== undefined && leadSeconds >= 0;
  const seconds = useCpld ? (cpldSeconds as number) + leadSeconds : hostSeconds;
  const minutes = seconds / 60;
  const singles = [0, 1, 2, 3].map((i) => last.s[i] ?? 0);
  const coincidences = last.s[4] ?? 0;
  const singlesPerMin = singles.map((n) => n / minutes);
  const tauS = gateWidthSeconds(gateWidthNs(config.gateTicks));
  const enabled = [...config.activeChannels].sort((a, b) => a - b);
  let accidentalPerS = 0;
  for (let a = 0; a < enabled.length; a++) {
    for (let b = a + 1; b < enabled.length; b++) {
      accidentalPerS += accidentalRate(
        (singlesPerMin[enabled[a] as number] ?? 0) / 60,
        (singlesPerMin[enabled[b] as number] ?? 0) / 60,
        tauS,
      );
    }
  }
  return {
    x,
    seconds,
    requestedSeconds: requested,
    singles,
    coincidences,
    ratePerMin: coincidences / minutes,
    sigmaPerMin: Math.sqrt(coincidences) / minutes,
    singlesPerMin,
    singlesSigmaPerMin: singles.map((n) => Math.sqrt(n) / minutes),
    accidentalPerMin: accidentalPerS * 60,
    interval: {
      hostSeconds,
      ...(cpldSeconds === undefined ? {} : { cpldSeconds }),
      ...(useCpld ? { leadSeconds } : {}),
      source: useCpld ? "cpld" : "host",
      method: useCpld ? METHOD_CPLD : METHOD_HOST,
    },
    warnings,
  };
}

// ── sessions ───────────────────────────────────────────────────────────────────────────────────

interface Saved {
  config: QnSessionConfig;
  purpose: Purpose;
}

function currentSession(agent: CalibrationAgent): Saved {
  const s = agent.status().session;
  if (s === null)
    throw new Error("no session is running: the board is not connected or configured");
  return { config: s.config, purpose: s.purpose };
}

function calibrationConfig(
  base: QnSessionConfig,
  patch: Partial<QnSessionConfig> = {},
): QnSessionConfig {
  return {
    ...base,
    statusIntervalMin: CALIBRATION_STATUS_INTERVAL_MIN,
    origin: "calibration",
    ...patch,
  };
}

export interface RestoreOutcome {
  ok: boolean;
  error?: string;
}

/**
 * Switches into a calibration session. `reconfigure` stores the calibration configuration before
 * its start sequence runs, so a failed start would leave the agent retrying INTO calibration: on
 * failure the previous configuration is restored, and the error says whether that worked.
 */
async function enterCalibration(agent: CalibrationAgent, saved: Saved): Promise<void> {
  try {
    await agent.reconfigure(calibrationConfig(saved.config), "calibration");
  } catch (e) {
    const outcome = await restore(agent, saved);
    throw new Error(
      `could not switch the board to calibration: ${errorText(e)}; ` +
        (outcome.ok
          ? "the previous configuration was restored"
          : (outcome.error ?? "the previous configuration was NOT restored")),
      { cause: e },
    );
  }
}

async function restore(agent: CalibrationAgent, saved: Saved): Promise<RestoreOutcome> {
  try {
    await agent.reconfigure(saved.config, saved.purpose);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `could not restore the previous configuration: ${errorText(e)}` };
  }
}

// ── threshold scan ─────────────────────────────────────────────────────────────────────────────

export interface ThresholdScanOptions extends TimeOptions {
  channel: Channel;
  fromMv: number;
  toMv: number;
  stepMv: number;
  seconds: number;
  onPoint: (p: PlateauPoint) => void;
  /** Called for the point that was discarded (the scan then stops, see the module comment). */
  onDiscard?: (d: DiscardedPoint) => void;
  signal: AbortSignal;
}

export interface ThresholdScanResult {
  points: PlateauPoint[];
  discarded: DiscardedPoint[];
  stopped: "completed" | "aborted" | "discarded";
  restore: RestoreOutcome;
}

function stepsOf(from: number, to: number, step: number): number[] {
  for (const [name, v] of [
    ["fromMv", from],
    ["toMv", to],
    ["stepMv", step],
  ] as const) {
    if (!Number.isInteger(v)) throw new RangeError(`${name} must be an integer number of mV`);
  }
  if (from < 0 || to > 4095) throw new RangeError("thresholds must be within 0..4095 mV");
  if (step <= 0) throw new RangeError("stepMv must be positive");
  if (to < from) throw new RangeError("toMv must not be below fromMv");
  const n = Math.floor((to - from) / step) + 1;
  if (n > MAX_SCAN_POINTS) throw new RangeError(`too many points (${String(n)}); widen the step`);
  return Array.from({ length: n }, (_, i) => from + i * step);
}

/** As `runThresholdScan`, with the discarded points and the restore outcome. */
export async function runThresholdScanDetailed(
  agent: CalibrationAgent,
  o: ThresholdScanOptions,
): Promise<ThresholdScanResult> {
  const steps = stepsOf(o.fromMv, o.toMv, o.stepMv);
  formatTlCommand(o.channel, o.fromMv); // validates the channel
  if (!Number.isFinite(o.seconds) || !(o.seconds > 0)) {
    throw new RangeError("seconds must be a positive, finite number");
  }
  const saved = currentSession(agent);
  const result: ThresholdScanResult = {
    points: [],
    discarded: [],
    stopped: "completed",
    restore: { ok: true },
  };
  if (o.signal.aborted) return { ...result, stopped: "aborted" };
  await enterCalibration(agent, saved);
  try {
    for (const mv of steps) {
      if (o.signal.aborted) {
        result.stopped = "aborted";
        break;
      }
      try {
        await applyThreshold(agent, o.channel, mv);
        const p = await measurePoint(agent, mv, {
          seconds: o.seconds,
          signal: o.signal,
          ...(o.now === undefined ? {} : { now: o.now }),
          ...(o.sleep === undefined ? {} : { sleep: o.sleep }),
        });
        result.points.push(p);
        o.onPoint(p);
      } catch (e) {
        if (!(e instanceof PointDiscardedError)) throw e;
        const d = { x: mv, reason: e.reason };
        if (o.signal.aborted) {
          result.stopped = "aborted";
        } else {
          result.discarded.push(d);
          o.onDiscard?.(d);
          result.stopped = "discarded";
        }
        break;
      }
    }
  } finally {
    result.restore = await restore(agent, saved);
  }
  return result;
}

/** `TL <ch> <mV>` and a read-back: a board that ignored the command is a discard, not a curve. */
async function applyThreshold(
  agent: CalibrationAgent,
  channel: Channel,
  mv: number,
): Promise<void> {
  try {
    await agent.controller.send(formatTlCommand(channel, mv));
    const back = await agent.controller.send("TL");
    if (back?.type !== "thresholds" || back.mv[channel] !== mv) {
      throw new PointDiscardedError(
        mv,
        `the board did not apply TL ${String(channel)} ${String(mv)}`,
      );
    }
  } catch (e) {
    if (e instanceof PointDiscardedError) throw e;
    throw new PointDiscardedError(mv, errorText(e));
  }
}

/**
 * Steps `TL <ch> <mV>` from `fromMv` to `toMv` and measures a point at each. Returns the points
 * taken (a discarded point ends the scan; use `onDiscard` or `runThresholdScanDetailed` to see it).
 * Runs as a calibration session and restores the previous configuration at the end or on abort.
 */
export async function runThresholdScan(
  agent: CalibrationAgent,
  o: ThresholdScanOptions,
): Promise<PlateauPoint[]> {
  return (await runThresholdScanDetailed(agent, o)).points;
}

// ── one scaler point ───────────────────────────────────────────────────────────────────────────

/**
 * One `RB ... DS` measurement of the current configuration (the CLI's `scalers`): runs as a
 * calibration session (no periodic `ST` reset can land inside it) and restores the previous
 * configuration afterwards. x of the point is 0 (there is no scanned quantity).
 */
export async function runScalersPoint(
  agent: CalibrationAgent,
  o: MeasureOptions,
): Promise<{ point: PlateauPoint; restore: RestoreOutcome }> {
  if (!(o.seconds > 0) || !Number.isFinite(o.seconds)) {
    throw new RangeError("seconds must be a positive number");
  }
  const saved = currentSession(agent);
  await enterCalibration(agent, saved);
  try {
    const point = await measurePoint(agent, 0, o);
    return { point, restore: await restore(agent, saved) };
  } catch (e) {
    const outcome = await restore(agent, saved);
    if (!outcome.ok && e instanceof PointDiscardedError) {
      throw new PointDiscardedError(e.x, `${e.reason}; ${outcome.error ?? "restore failed"}`);
    }
    throw e;
  }
}

// ── high-voltage plateau ───────────────────────────────────────────────────────────────────────

export interface HvPointOptions extends TimeOptions {
  channel: Channel;
  referenceChannel: Channel;
  volts: number;
  seconds: number;
  signal?: AbortSignal;
}

/**
 * One point at the voltage the user typed (the human set the potentiometer and read the
 * multimeter). x = volts; `coincidences` is S4 of the channel pair, `singlesPerMin[channel]` the
 * singles of the channel under test. The agent must be in a session that enables both channels.
 */
export async function measureHvPoint(
  agent: CalibrationAgent,
  o: HvPointOptions,
): Promise<PlateauPoint> {
  const cfg = agent.status().session?.config;
  if (cfg !== undefined) {
    for (const ch of [o.channel, o.referenceChannel]) {
      if (!cfg.activeChannels.includes(ch)) {
        throw new PointDiscardedError(
          o.volts,
          `channel ${String(ch)} is not enabled in the session`,
        );
      }
    }
  }
  return measurePoint(agent, o.volts, {
    seconds: o.seconds,
    ...(o.signal === undefined ? {} : { signal: o.signal }),
    ...(o.now === undefined ? {} : { now: o.now }),
    ...(o.sleep === undefined ? {} : { sleep: o.sleep }),
  });
}

export interface HvSessionOptions extends TimeOptions {
  channel: Channel;
  /** The trigger counter, held at a constant voltage (manual: 0.7 to 0.9 V). */
  referenceChannel: Channel;
  /** Seconds per point (manual: 2 to 3 minutes; default 120). */
  seconds?: number;
  /** Points of an earlier run, to resume it. */
  points?: readonly PlateauPoint[];
  /**
   * Sets every channel's threshold to this value (mV) when the calibration session opens: the
   * manual's advice before an HV plateau is 300 mV on all channels. The board's own configuration
   * comes back when the session stops.
   */
  allThresholdsMv?: number;
}

export type HvMeasureResult = { ok: true; point: PlateauPoint } | { ok: false; reason: string };

export interface HvPlateauSession {
  readonly channel: Channel;
  readonly referenceChannel: Channel;
  readonly seconds: number;
  /** The accepted points, in the order measured (discarded ones are never here). */
  readonly points: readonly PlateauPoint[];
  /** `idle` before the first point, `active` while the calibration session is open, `stopped` after `stop`. */
  readonly state: "idle" | "active" | "stopped";
  /** Parses what the user typed, then measures. Never throws for bad input or a discarded point. */
  measure(input: string | number, signal?: AbortSignal): Promise<HvMeasureResult>;
  /** Drops the last point (the user typed a wrong voltage). */
  removeLast(): PlateauPoint | undefined;
  suggestion(): OperatingPoint | null;
  /** Ends the calibration session and restores the previous configuration. `measure` resumes it. */
  stop(): Promise<RestoreOutcome>;
  /** The plateau data to store with the calibration. */
  plateauData(): PlateauData;
}

/**
 * Accumulates the points of a high-voltage plateau. The human loop is driven by the caller (the
 * CLI): ask for the voltage, call `measure`, show the point and the suggestion, repeat until the
 * user stops. `stop()` can be followed by more `measure` calls, or the points can be passed to a
 * new session to resume later.
 */
export function createHvPlateauSession(
  agent: CalibrationAgent,
  o: HvSessionOptions,
): HvPlateauSession {
  if (o.channel === o.referenceChannel) {
    throw new RangeError("the reference channel must differ from the channel under test");
  }
  const seconds = o.seconds ?? DEFAULT_HV_SECONDS;
  if (!(seconds > 0)) throw new RangeError("seconds must be a positive number");
  const all = o.allThresholdsMv;
  if (all !== undefined && (!Number.isInteger(all) || all < 0 || all > 4095)) {
    throw new RangeError("the common threshold must be an integer within 0..4095 mV");
  }
  const points: PlateauPoint[] = [...(o.points ?? [])];
  let saved: Saved | null = null;
  let state: "idle" | "active" | "stopped" = "idle";

  const begin = async (): Promise<void> => {
    const cur = agent.status().session;
    if (state === "active" && cur?.purpose === "calibration") return;
    if (saved === null || cur?.purpose !== "calibration") saved = currentSession(agent);
    const channels = [...new Set([o.channel, o.referenceChannel])].sort((a, b) => a - b);
    await agent.reconfigure(
      calibrationConfig(saved.config, {
        activeChannels: channels,
        fold: 2,
        ...(all === undefined ? {} : { thresholdsMv: { "0": all, "1": all, "2": all, "3": all } }),
      }),
      "calibration",
    );
    state = "active";
  };

  return {
    channel: o.channel,
    referenceChannel: o.referenceChannel,
    seconds,
    get points() {
      return points;
    },
    get state() {
      return state;
    },
    async measure(input, signal) {
      const volts =
        typeof input === "number" ? parseVoltageInput(String(input)) : parseVoltageInput(input);
      if (!volts.ok) return { ok: false, reason: volts.reason };
      try {
        await begin();
        const point = await measureHvPoint(agent, {
          channel: o.channel,
          referenceChannel: o.referenceChannel,
          volts: volts.volts,
          seconds,
          ...(signal === undefined ? {} : { signal }),
          ...(o.now === undefined ? {} : { now: o.now }),
          ...(o.sleep === undefined ? {} : { sleep: o.sleep }),
        });
        points.push(point);
        return { ok: true, point };
      } catch (e) {
        if (e instanceof PointDiscardedError) return { ok: false, reason: e.reason };
        return { ok: false, reason: errorText(e) };
      }
    },
    removeLast: () => points.pop(),
    suggestion: () => suggestOperatingPoint(points, { metric: "coincidences", channel: o.channel }),
    async stop() {
      const prev = saved;
      saved = null;
      state = "stopped";
      if (prev === null) return { ok: true };
      return restore(agent, prev);
    },
    plateauData() {
      return JSON.parse(
        JSON.stringify({
          kind: "hv",
          channel: o.channel,
          referenceChannel: o.referenceChannel,
          seconds,
          points,
          suggestion: suggestOperatingPoint(points, { metric: "coincidences", channel: o.channel }),
        }),
      ) as PlateauData;
    },
  };
}
