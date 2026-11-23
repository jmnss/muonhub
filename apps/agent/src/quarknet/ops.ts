/**
 * The operations the console and calibration CLI (and, later, the panel pages) offer on a running
 * QuarkNet agent (spec 0093 FR4, FR4b). This is a thin layer over the engine: validation of what a
 * person typed, one job at a time, the abort handle, and the saving of a calibration. It exists in
 * two forms behind the same interface:
 *  - `QuarkNetOps` here, used in-process (standalone CLI, and by the owner-only qn-control.sock),
 *  - `HttpQnClient` (cli/http-client.ts), which calls a running daemon's control sockets.
 *
 * Every command the operations cause goes through the agent's command queue, so it is in the raw
 * layer and the event log; `onCommand` lets the caller show each one ("> CMD").
 */
import type { v2 } from "@muonhub/shared";
import type { QuarkNetAgent, QnStatus } from "./agent.js";
import { classifyCommand, validateConsoleLine } from "./commands.js";
import { parseVoltageInput } from "./calibration/input.js";
import type { OperatingPoint, PlateauPoint } from "./calibration/plateau.js";
import {
  applyCalibrationToConfig,
  buildCalibration,
  nextCalibrationVersion,
  saveCalibrationResult,
} from "./calibration/result.js";
import {
  PointDiscardedError,
  createHvPlateauSession,
  runScalersPoint,
  runThresholdScanDetailed,
  type DiscardedPoint,
  type HvPlateauSession,
  type RestoreOutcome,
  type ThresholdScanResult,
} from "./calibration/scan.js";
import { suggestThreshold, type ThresholdSuggestion } from "./calibration/threshold.js";
import type { QnResponse } from "./responses.js";

export type Channel = 0 | 1 | 2 | 3;

/** An error with the HTTP-style status the control channel reports (400 input, 404, 409 state, 502 board). */
export class QnOpsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "QnOpsError";
  }
}

export interface JobHandlers {
  /** Every command written to the board while the call runs, in order. */
  onCommand?: (text: string) => void;
  onPoint?: (p: PlateauPoint) => void;
  onDiscard?: (d: DiscardedPoint) => void;
}

export interface ConsoleResult {
  line: string;
  response: QnResponse | null;
  /** Reason of the new session when the command started one, else null. */
  newSession: string | null;
  commands: string[];
}

export interface ScalersResult {
  point: PlateauPoint;
  restore: RestoreOutcome;
}

export interface ThresholdScanRequest {
  channel: number;
  fromMv: number;
  toMv: number;
  stepMv: number;
  seconds: number;
}

export interface ThresholdScanOutcome extends ThresholdScanResult {
  /** The singles noise kink (manual ch. 2); `x` is null when there is none. HV uses the plateau rule. */
  suggestion: ThresholdSuggestion;
}

export interface HvStartRequest {
  channel: number;
  referenceChannel: number;
  seconds: number;
  /** Set every threshold to this many mV when the session opens (the manual's 300 mV default). */
  setAllThresholdsMv?: number;
}

export interface HvView {
  channel: Channel;
  referenceChannel: Channel;
  seconds: number;
  state: "idle" | "active" | "stopped";
  points: PlateauPoint[];
  /** Points that were discarded (board reset, console command, ...): shown, never plotted. */
  discarded: DiscardedPoint[];
  suggestion: OperatingPoint | null;
}

export type HvMeasureOutcome =
  | { ok: true; point: PlateauPoint; view: HvView }
  | { ok: false; kind: "input" | "discarded"; reason: string; view: HvView };

export type HvFinishRequest =
  { action: "accept" } | { action: "override"; volts: string } | { action: "discard" };

export interface HvFinishOutcome {
  /** The saved calibration; null when the plateau was discarded. */
  calibration: v2.Calibration | null;
  plateau: HvView;
  restore: RestoreOutcome;
}

export interface ApplyOutcome {
  version: number;
  thresholdsMv: Record<string, number>;
  notes: string[];
  newSession: string | null;
}

/** What the CLI needs; implemented in-process by `QuarkNetOps` and over the socket by `HttpQnClient`. */
export interface QnOps {
  status(): Promise<QnStatus>;
  console(line: string): Promise<ConsoleResult>;
  scalers(seconds: number, h?: JobHandlers): Promise<ScalersResult>;
  thresholdScan(o: ThresholdScanRequest, h?: JobHandlers): Promise<ThresholdScanOutcome>;
  hvStart(o: HvStartRequest): Promise<HvView>;
  hvView(): Promise<HvView | null>;
  hvMeasure(input: string, h?: JobHandlers): Promise<HvMeasureOutcome>;
  hvRemoveLast(): Promise<HvView>;
  hvFinish(a: HvFinishRequest): Promise<HvFinishOutcome>;
  hvStop(): Promise<RestoreOutcome>;
  calibrations(): Promise<v2.Calibration[]>;
  applyCalibration(version: number): Promise<ApplyOutcome>;
  /** Aborts the running scan, scaler point or HV measurement; true when something was running. */
  abort(): Promise<boolean>;
}

/** What the local panel needs: the CLI operations plus the explicit `SA 1` button. */
export interface QnPanelOps extends QnOps {
  saveToBoard(): Promise<{ commands: string[] }>;
}

export const MAX_SCALER_SECONDS = 3600;
const CLI_AUTHOR_UID = "localoperator";

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const asChannel = (name: string, v: number): Channel => {
  if (!Number.isInteger(v) || v < 0 || v > 3) {
    throw new QnOpsError(400, `${name} must be a channel number 0 to 3`);
  }
  return v as Channel;
};

/** Anything that reaches the engine as a RangeError is the caller's input; the rest is the board or the state. */
function translate(e: unknown): QnOpsError {
  if (e instanceof QnOpsError) return e;
  if (e instanceof RangeError) return new QnOpsError(400, e.message);
  if (e instanceof PointDiscardedError) return new QnOpsError(409, e.message);
  const msg = errorText(e);
  if (/not connected|no session/i.test(msg)) return new QnOpsError(409, msg);
  return new QnOpsError(502, msg);
}

export class QuarkNetOps implements QnPanelOps {
  private job: { name: string; abort: AbortController } | null = null;
  private hv: {
    session: HvPlateauSession;
    discarded: DiscardedPoint[];
  } | null = null;
  private readonly now: () => number;

  constructor(
    private readonly agent: QuarkNetAgent,
    o: { now?: () => number } = {},
  ) {
    this.now = o.now ?? Date.now;
  }

  status(): Promise<QnStatus> {
    return Promise.resolve(this.agent.status());
  }

  async console(line: string): Promise<ConsoleResult> {
    // Stricter than the engine's trim-based check: a CR, LF or any control character anywhere in
    // what was sent is injection of a second command, never a formatting accident.
    if (/[^\x20-\x7e]/.test(line)) {
      throw new QnOpsError(400, "only printable ASCII on one line is allowed (no CR, LF or tabs)");
    }
    const checked = validateConsoleLine(line);
    if (!checked.ok) throw new QnOpsError(400, checked.reason);
    // A line that changes the board never runs under a calibration job or an open HV session (it
    // would alter or be undone by their temporary settings); `SA` has the stricter guards of
    // saveToBoard: science session only.
    if (/^SA\b/i.test(checked.line)) {
      this.assertCanSaveToBoard();
    } else if (classifyCommand(checked.line) !== "query") {
      this.assertIdle();
    }
    const before = this.agent.status().session?.id ?? null;
    const commands: string[] = [];
    const off = this.agent.onCommand((t) => commands.push(t));
    try {
      const response = await this.agent.console(checked.line);
      const after = this.agent.status().session?.id ?? null;
      const started = classifyCommand(checked.line) !== "query" && after !== before;
      return {
        line: checked.line,
        response,
        newSession: started ? `console command: ${checked.line}` : null,
        commands,
      };
    } catch (e) {
      throw translate(e);
    } finally {
      off();
    }
  }

  async scalers(seconds: number, h: JobHandlers = {}): Promise<ScalersResult> {
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_SCALER_SECONDS) {
      throw new QnOpsError(400, `seconds must be between 1 and ${String(MAX_SCALER_SECONDS)}`);
    }
    return this.run("scalers", h, true, (signal) =>
      runScalersPoint(this.agent, { seconds, signal, now: this.now }),
    );
  }

  async thresholdScan(o: ThresholdScanRequest, h: JobHandlers = {}): Promise<ThresholdScanOutcome> {
    const channel = asChannel("channel", o.channel);
    if (!Number.isInteger(o.seconds) || o.seconds < 1 || o.seconds > MAX_SCALER_SECONDS) {
      throw new QnOpsError(400, `seconds must be between 1 and ${String(MAX_SCALER_SECONDS)}`);
    }
    return this.run("threshold scan", h, true, async (signal) => {
      const r = await runThresholdScanDetailed(this.agent, {
        channel,
        fromMv: o.fromMv,
        toMv: o.toMv,
        stepMv: o.stepMv,
        seconds: o.seconds,
        signal,
        now: this.now,
        onPoint: (p) => h.onPoint?.(p),
        onDiscard: (d) => h.onDiscard?.(d),
      });
      return {
        ...r,
        suggestion: suggestThreshold(r.points, { channel, stepMv: o.stepMv }),
      };
    });
  }

  // ── HV plateau ─────────────────────────────────────────────────────────────────────────────

  async hvStart(o: HvStartRequest): Promise<HvView> {
    if (this.hv !== null) throw new QnOpsError(409, "an HV plateau session is already open");
    if (this.job !== null) throw new QnOpsError(409, `a ${this.job.name} is running`);
    const channel = asChannel("channel", o.channel);
    const referenceChannel = asChannel("reference channel", o.referenceChannel);
    if (!Number.isFinite(o.seconds) || o.seconds < 1 || o.seconds > MAX_SCALER_SECONDS) {
      throw new QnOpsError(400, `seconds must be between 1 and ${String(MAX_SCALER_SECONDS)}`);
    }
    try {
      const session = createHvPlateauSession(this.agent, {
        channel,
        referenceChannel,
        seconds: o.seconds,
        now: this.now,
        ...(o.setAllThresholdsMv === undefined ? {} : { allThresholdsMv: o.setAllThresholdsMv }),
      });
      this.hv = { session, discarded: [] };
      // The calibration session opens with the first typed point (the human sets the voltage first).
      return this.view();
    } catch (e) {
      throw translate(e);
    }
  }

  hvView(): Promise<HvView | null> {
    return Promise.resolve(this.hv === null ? null : this.view());
  }

  async hvMeasure(input: string, h: JobHandlers = {}): Promise<HvMeasureOutcome> {
    const hv = this.requireHv();
    const parsed = parseVoltageInput(String(input));
    if (!parsed.ok) return { ok: false, kind: "input", reason: parsed.reason, view: this.view() };
    return this.run("HV measurement", h, false, async (signal) => {
      const r = await hv.session.measure(input, signal);
      if (r.ok) return { ok: true, point: r.point, view: this.view() } as const;
      hv.discarded.push({ x: parsed.volts, reason: r.reason });
      return { ok: false, kind: "discarded", reason: r.reason, view: this.view() } as const;
    });
  }

  hvRemoveLast(): Promise<HvView> {
    const hv = this.requireHv();
    hv.session.removeLast();
    return Promise.resolve(this.view());
  }

  async hvFinish(a: HvFinishRequest): Promise<HvFinishOutcome> {
    const hv = this.requireHv();
    if (this.job !== null) throw new QnOpsError(409, `a ${this.job.name} is running`);
    const view = this.view();
    let calibration: v2.Calibration | null = null;
    if (a.action !== "discard") {
      const suggestion = hv.session.suggestion();
      let value: number;
      let origin: "suggested" | "manual";
      if (a.action === "accept") {
        if (suggestion === null) {
          throw new QnOpsError(409, "there is no suggestion yet: measure more points or override");
        }
        value = suggestion.x;
        origin = "suggested";
      } else {
        const v = parseVoltageInput(a.volts);
        if (!v.ok) throw new QnOpsError(400, v.reason);
        value = v.volts;
        origin = "manual";
      }
      try {
        const status = this.agent.status();
        calibration = buildCalibration({
          deviceId: status.deviceId,
          version: nextCalibrationVersion(this.agent.store, status.deviceId),
          authorUid: CLI_AUTHOR_UID,
          createdAt: this.now(),
          choices: [
            {
              kind: "hv",
              channel: hv.session.channel,
              value,
              origin,
              ...(origin === "suggested" && suggestion !== null
                ? { uncertainty: suggestion.uncertainty }
                : {}),
            },
          ],
          note: `HV plateau of channel ${String(hv.session.channel)} against reference channel ${String(hv.session.referenceChannel)}`,
        });
        saveCalibrationResult(this.agent.store, calibration, {
          kind: "hv",
          points: hv.session.points,
          suggestion,
        });
      } catch (e) {
        throw translate(e); // the session stays open: nothing was saved
      }
    }
    const restore = await hv.session.stop();
    this.hv = null;
    return { calibration, plateau: view, restore };
  }

  async hvStop(): Promise<RestoreOutcome> {
    const hv = this.hv;
    if (hv === null) return { ok: true };
    const restore = await hv.session.stop();
    this.hv = null;
    return restore;
  }

  // ── calibrations ───────────────────────────────────────────────────────────────────────────

  calibrations(): Promise<v2.Calibration[]> {
    try {
      return Promise.resolve(this.agent.store.listCalibrations(this.agent.status().deviceId));
    } catch (e) {
      return Promise.reject(translate(e));
    }
  }

  async applyCalibration(version: number): Promise<ApplyOutcome> {
    if (this.job !== null || this.hv !== null) {
      throw new QnOpsError(409, "finish the running calibration job before applying a calibration");
    }
    const list = await this.calibrations();
    const cal = list.find((c) => c.version === version);
    if (cal === undefined) throw new QnOpsError(404, `no calibration version ${String(version)}`);
    const session = this.agent.status().session;
    if (session === null)
      throw new QnOpsError(409, "no session is running: the board is not configured");
    let plan;
    try {
      plan = applyCalibrationToConfig(session.config, cal);
    } catch (e) {
      throw translate(e);
    }
    const before = session.id;
    try {
      await this.agent.reconfigure(plan.config, "science");
    } catch (e) {
      throw translate(e);
    }
    const after = this.agent.status().session?.id ?? null;
    return {
      version,
      thresholdsMv: plan.applied,
      notes: plan.notes,
      newSession:
        after !== null && after !== before
          ? `calibration version ${String(version)} applied`
          : null,
    };
  }

  /**
   * `SA 1`: stores the board's current settings in its own memory. Only when nothing is running
   * (a calibration job or an open HV session would save its temporary settings), and only ever on
   * an explicit request: nothing else in the agent sends it.
   */
  /** No calibration job and no open HV session (their temporary settings must not be touched). */
  private assertIdle(): void {
    if (this.job !== null) throw new QnOpsError(409, `a ${this.job.name} is running`);
    if (this.hv !== null) {
      throw new QnOpsError(409, "an HV plateau session is open: finish or stop it first");
    }
  }

  private assertCanSaveToBoard(): void {
    this.assertIdle();
    const session = this.agent.status().session;
    if (session === null)
      throw new QnOpsError(409, "no session is running: the board is not configured");
    if (session.purpose !== "science") {
      throw new QnOpsError(
        409,
        "the board is in a calibration session: its settings are temporary",
      );
    }
  }

  async saveToBoard(): Promise<{ commands: string[] }> {
    this.assertCanSaveToBoard();
    const commands: string[] = [];
    const off = this.agent.onCommand((t) => commands.push(t));
    try {
      await this.agent.controller.send("SA 1", "manual");
      return { commands };
    } catch (e) {
      throw translate(e);
    } finally {
      off();
    }
  }

  async abort(): Promise<boolean> {
    if (this.job === null) return false;
    this.job.abort.abort();
    return true;
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  private requireHv(): { session: HvPlateauSession; discarded: DiscardedPoint[] } {
    if (this.hv === null) throw new QnOpsError(409, "no HV plateau session is open");
    return this.hv;
  }

  private view(): HvView {
    const hv = this.requireHv();
    const s = hv.session;
    return {
      channel: s.channel,
      referenceChannel: s.referenceChannel,
      seconds: s.seconds,
      state: s.state,
      points: [...s.points],
      discarded: [...hv.discarded],
      suggestion: s.suggestion(),
    };
  }

  /** One job at a time; scans and scaler points cannot run while an HV session holds the calibration session. */
  private async run<T>(
    name: string,
    h: JobHandlers,
    exclusiveOfHv: boolean,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.job !== null) throw new QnOpsError(409, `a ${this.job.name} is already running`);
    if (exclusiveOfHv && this.hv !== null) {
      throw new QnOpsError(409, "an HV plateau session is open: finish or stop it first");
    }
    const abort = new AbortController();
    this.job = { name, abort };
    const off = this.agent.onCommand((t) => h.onCommand?.(t));
    try {
      return await fn(abort.signal);
    } catch (e) {
      throw translate(e);
    } finally {
      off();
      this.job = null;
    }
  }
}
