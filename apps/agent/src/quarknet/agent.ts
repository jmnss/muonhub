/**
 * The QuarkNet CRMD 6000 agent (spec 0093 FR1, FR6): source supervisor -> framer -> raw layer ->
 * command controller -> decoders -> QuarkNet tables. It does not reuse the CosmicWatch
 * `Agent`/`Pipeline`, which are built around one event per line.
 *
 * ## Data flow
 *  - every framed line is stored in the raw layer first (incoming), then handed to
 *    `controller.feed`; every command is stored (flag `RAW_FLAG_OUTGOING`, plus
 *    `RAW_FLAG_MANUAL` for the console) before it is written.
 *  - unsolicited lines: events go to the trigger assembler (a trigger is stored when the next one
 *    starts; GPS time from `eventGpsTimeMs` and the measured CPLD clock, `null` when not valid),
 *    then into the minute builder; orphan continuation lines go to `qn_orphans`. The periodic `ST`
 *    line plus the unlabelled `DS` that follows it become one scaler interval row and feed the
 *    pressure and temperature of the minute.
 *
 * ## Sessions
 * A session is one continuous run of one configuration. A new one starts on every (re)connect, on
 * `reconfigure`, on a console command that is not a plain query, and after a board reset (the
 * `00000000` initialising lines). The old one is ended with its reason. A session row exists only
 * once the configuration was applied and read back from the board; the raw lines of the sequence
 * before that carry no session id (they are still in the raw layer, in order).
 *
 * ## Start sequence (real command set, see docs/science/SERIAL-FORMATS.md section 6)
 *     CD, <startupQueries>, TL <ch> <mV> per active channel, WC 00 <xy>, WC 02/03 (gate),
 *     ST 3 <n>, DC, TL (read-back), CE
 * Any timeout or `Syntax Err?` aborts the sequence: `CE` is never sent, `status().lastError` is set,
 * the event log gets an error row and a retry is scheduled with backoff. A read-back that disagrees
 * with what was sent is the same kind of error (code `quarknet-config-mismatch`). The same queries
 * run at the end of a session that ends gracefully.
 *
 * ## API for the calibration engine (Task 10)
 * `controller` (queue commands), `store` (QuarkNet tables), `reconfigure(next, purpose)` (end the
 * session, apply a full configuration, new session), `console(line)` (queries stay in the
 * session; any other command ends it and the new session adopts the board's read-back),
 * `status()`, and `onScalers` / `onEvent` for live readings (scaler intervals with rates per
 * minute and their sqrt(N), complete minutes, session boundaries).
 */
import { randomUUID } from "node:crypto";
import type { QuarkNetConfig } from "../config.js";
import { LineFramer, type FramedLine } from "../framing/framer.js";
import type { Condition, Reporter } from "../reporter.js";
import type { AgentLineSource, SourceFactory } from "../sources/types.js";
import { SourceSupervisor, type SourceState } from "../sources/supervisor.js";
import { deviceLabel, type AgentStatus } from "../status.js";
import { classifyDisk, type DiskLevel, type DiskProbe } from "../disk.js";
import { RAW_FLAG_MANUAL, RAW_FLAG_OUTGOING, RAW_FLAG_WRITE_FAILED } from "../store/types.js";
import type { LocalStore, RawLineRow } from "../store/types.js";
import { spanTicksForGate, TriggerAssembler, type AssembledTrigger } from "./assembler.js";
import { CpldClock, NOMINAL_CPLD_HZ } from "./clock.js";
import {
  classifyCommand,
  formatGateCommands,
  formatTlCommand,
  formatWcCommand,
  validateConsoleLine,
} from "./commands.js";
import { QuarkNetController, type CommandOrigin } from "./controller.js";
import { boardIntervalSeconds, type BoardDisplay } from "./board-interval.js";
import { checkScalers, StallDetector } from "./daq-check.js";
import { QUARKNET_6000 } from "./device-type.js";
import { eventGpsTimeMs } from "./gps-time.js";
import { QnMinuteBuilder } from "./minutes.js";
import type { QnLine, QnResponse } from "./responses.js";
import {
  QnSessionConfigSchema,
  type QnMinute,
  type QnSession,
  type QnSessionConfig,
  type QuarkNetStore,
  type ScalerInterval,
} from "./store.js";
import { DECODER_VERSION, type EventWords } from "./words.js";

/** Read-only queries sent after `CD` (no `H2` on this firmware; `V2`, `V3`, `H1` kept out to be quick). */
export const DEFAULT_START_QUERIES: readonly string[] = [
  "DG",
  "DC",
  "DT",
  "DS",
  "BA",
  "TH",
  "TI",
  "V1",
  "TL",
];

/** A minute is closed this long after it ends, so a late line cannot land in a decided minute. */
const MINUTE_LAG_MS = 2000;
const ADVANCE_EVERY_MS = 5000;
/** The unlabelled `DS` must follow its `ST` within this time to be paired with it. */
const PAIR_WINDOW_MS = 5000;
const END_QUERIES_MAX_MS = 10_000;
const STOP_QUERIES_MAX_MS = 4000;
const THROTTLE_MS = 30_000;
/** Initialising lines of one power-up come as a burst; one reset is handled once per burst. */
const RESET_BURST_MS = 2000;
/** A counter that advances more than this beyond the host time between two lines did not run forward. */
const COUNTER_TOLERANCE_MS = 10_000;
/** The counter check only compares lines this close in host time (the 32-bit counter wraps every 172 s). */
const COUNTER_MAX_GAP_MS = 60_000;
/** Samples of (GPS - host) kept for the median, and the minimum before it is trusted. */
const OFFSET_SAMPLES = 101;
const OFFSET_MIN_SAMPLES = 5;
const DEFAULT_DISK_INTERVAL_MS = 30_000;

export type QnPhase = "idle" | "starting" | "running" | "error";

export interface QnError {
  at: number;
  code:
    "quarknet-start-failed" | "quarknet-config-mismatch" | "raw-store-failed" | "storage-stopped";
  message: string;
}

/** One scaler interval with its rates per minute (null for running totals) and sqrt(N) per minute. */
export interface QnScalerReading {
  sessionId: string;
  interval: ScalerInterval;
  /** Counts per minute for S0..S4; null when the interval is a running total. */
  ratesPerMin: number[] | null;
  /** sqrt(N) / minutes for S0..S4; null with `ratesPerMin`. */
  sigmaPerMin: number[] | null;
}

export type QnAgentEvent =
  | { kind: "session-start"; session: QnSession }
  | { kind: "session-end"; sessionId: string; reason: string; at: number }
  | ({ kind: "scalers" } & QnScalerReading)
  | { kind: "minute"; minute: QnMinute }
  | { kind: "error"; error: QnError }
  /** An `ST` status report arrived; `resets` when `ST 3` mode resets the counters at it. */
  | { kind: "status-report"; sessionId: string | null; at: number; resets: boolean }
  /** The counters were reset at a display whose scaler row could not be read (ST/DS unpaired). */
  | { kind: "unpaired-scalers"; sessionId: string | null; at: number };

export interface QnStatus {
  version: string;
  deviceId: string;
  now: number;
  startedAt: number;
  /** Connection state of the serial source. */
  connection: SourceState;
  phase: QnPhase;
  session: {
    id: string;
    purpose: "science" | "calibration";
    startedAt: number;
    config: QnSessionConfig;
  } | null;
  /**
   * `hz`: CPLD clock measured from the 1PPS words. `offsetMs`: running median of (GPS time - host
   * receive time) over timed triggers, `null` while there are too few (source then `null`).
   */
  clock: { hz: number | null; offsetMs: number | null; source: "gps" | null };
  gps: { valid: boolean | null; satellites: number | null };
  /** Why triggers have no GPS time (null while the last trigger was timed). */
  timing: { timedTriggers: number; untimedTriggers: number; reason: string | null };
  lastMinute: QnMinute | null;
  lastScalers: QnScalerReading | null;
  lastError: QnError | null;
  /** Conditions raised and not yet cleared (e.g. no coincidences, disk low). */
  conditions: Condition[];
  /** Triggers stored by this run. */
  triggers: number;
  orphanLines: number;
  discardedMinutes: number;
  /** Minutes not emitted because they touched a disconnect. */
  gapMinutes: number;
  /** Items that arrived for a minute already decided (never silently lost). */
  lateItems: number;
  /** Decided minutes (stored or skipped) that received late items; stored minutes are never rewritten. */
  lateMinutes: number[];
  /** Lines the raw store could not take (and from which nothing was derived). */
  rawLinesLost: number;
  /** Complete minutes not stored because the database already held that minute. */
  duplicateMinutes: number;
  /** Board resets and counter discontinuities that ended a session. */
  counterAnomalies: number;
  malformedLines: number;
  maintenanceMode: boolean;
}

export interface QuarkNetAgentDeps {
  version: string;
  deviceId: string;
  /** Raw layer, events log and outbox counts. */
  localStore: LocalStore;
  /** QuarkNet tables (same database). */
  store: QuarkNetStore;
  reporter: Reporter;
  factory: SourceFactory;
  config: QuarkNetConfig;
  silenceWindowMs: number;
  synthetic?: boolean;
  now?: () => number;
  /** Test knobs. */
  commandTimeoutMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  newSessionId?: () => string;
  /** Free-space probe (the same one the CosmicWatch agent uses); without it the disk is not watched. */
  diskProbe?: DiskProbe;
  disk?: { lowBytes: number; floorBytes: number };
  diskIntervalMs?: number;
}

/** The sequence was superseded (connection lost, board reset, stop): not a failure to report. */
class StartAborted extends Error {}
class ConfigMismatch extends Error {}

interface ActiveSession {
  id: string;
  purpose: "science" | "calibration";
  startedAt: number;
  config: QnSessionConfig;
  builder: QnMinuteBuilder;
  clock: CpldClock;
  seq: number;
  lastScalerAt: number | null;
  /** `RB` was sent since the last scaler row: the next row covers RB -> its display. */
  resetByRb: boolean;
  stSentAt: number;
  /** False until CE was acknowledged (minute coverage starts then), and always in a calibration. */
  counting: boolean;
  /** Host time coverage started (valid when `counting`). */
  countingSince: number;
  minutesStored: number;
  /** Last distinct counter words (word 1, word 10) with their host receive time. */
  lastTrigger: { v: number; host: number } | null;
  lastPps: { v: number; host: number } | null;
  /** Triggers received since the board last reset its counters (compared with S4 at the display). */
  received: number;
  stall: StallDetector;
  /** The status line at which the board last reset its counters; null when the reset was not one. */
  lastDisplay: BoardDisplay | null;
  /** Counter word of the last stored trigger: tells a late delivery from missing events. */
  lastStoredWord: number | null;
  /** Set when the session is being ended: no more derived rows. */
  closing: boolean;
}

interface BoardView {
  activeChannels: number[];
  fold: number;
  gateTicks: number;
  thresholds: [number, number, number, number];
}

const KEYS = ["0", "1", "2", "3"] as const;
const hex8 = (n: number): string => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The commands that apply a session configuration, in order (throws RangeError when invalid). */
export function planConfigCommands(cfg: QnSessionConfig): string[] {
  const channels = [...cfg.activeChannels].sort((a, b) => a - b);
  const out: string[] = [];
  for (const ch of channels) {
    out.push(
      formatTlCommand(ch as 0 | 1 | 2 | 3, cfg.thresholdsMv[String(ch) as (typeof KEYS)[number]]),
    );
  }
  out.push(formatWcCommand(channels, cfg.fold));
  out.push(...formatGateCommands(cfg.gateTicks));
  out.push(`ST 3 ${String(cfg.statusIntervalMin)}`);
  return out;
}

function boardView(dc: QnResponse | null, tl: QnResponse | null): BoardView {
  if (dc?.type !== "control") throw new Error("no DC read-back from the board");
  if (tl?.type !== "thresholds") throw new Error("no TL read-back from the board");
  const c0 = dc.c[0];
  const activeChannels = [0, 1, 2, 3].filter((ch) => ((c0 >> ch) & 1) === 1);
  return {
    activeChannels,
    fold: ((c0 >> 4) & 3) + 1,
    gateTicks: dc.c[2] + 256 * dc.c[3],
    thresholds: tl.mv,
  };
}

export class QuarkNetAgent {
  readonly reporter: Reporter;
  readonly localStore: LocalStore;
  readonly store: QuarkNetStore;
  readonly controller: QuarkNetController;
  readonly supervisor: SourceSupervisor;
  /** Resolves when a finite source ended or the agent stopped. */
  readonly finished: Promise<void>;

  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly queries: readonly string[];
  private resolveFinished!: () => void;
  private framer = new LineFramer();
  private readonly assembler = new TriggerAssembler();
  private source: AgentLineSource | null = null;
  private session: ActiveSession | null = null;
  private phase: QnPhase = "idle";
  private epoch = 0;
  private stopping = false;
  private chain: Promise<unknown> = Promise.resolve();
  private override: { config: QnSessionConfig; purpose: "science" | "calibration" } | null = null;
  private lastPurpose: "science" | "calibration" = "science";
  private lastStatusInterval: number;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private retryMode: "apply" | "adopt" = "apply";
  private advanceTimer: NodeJS.Timeout | null = null;
  private stMode: number | null = null;
  private openHost: number | null = null;
  private lastHostTs = 0;
  /** The last ST line, waiting for its DS; `received`: events counted when it came (the reset). */
  private pendingStatus: {
    at: number;
    r: Extract<QnResponse, { type: "status" }>;
    received: number;
  } | null = null;
  private lastError: QnError | null = null;
  private lastMinute: QnMinute | null = null;
  private lastScalers: QnScalerReading | null = null;
  private gpsValid: boolean | null = null;
  private satellites: number | null = null;
  private timed = 0;
  private untimed = 0;
  private untimedReason: string | null = null;
  private triggers = 0;
  private malformed = 0;
  private discardedBase = 0;
  private gapBase = 0;
  private lateBase = 0;
  private prevHostTs = 0;
  private lastResetAt = Number.NEGATIVE_INFINITY;
  private lastConfigCmdAt = Number.NEGATIVE_INFINITY;
  private rawLost = 0;
  private rawFailed = false;
  private storageHalted = false;
  private diskFree: number | null = null;
  /** The watched drives last found unreadable, joined (empty when none). */
  private unreadableDrives = "";
  private diskLevel: DiskLevel = "ok";
  private diskTimer: NodeJS.Timeout | null = null;
  private restarts = 0;
  private duplicates = 0;
  private anomalies = 0;
  private offsets: number[] = [];
  private offsetMs: number | null = null;
  private lateSeen = 0;
  private lateMinutesBase: number[] = [];
  private readonly throttle = new Map<string, number>();
  private readonly listeners = new Set<(e: QnAgentEvent) => void>();
  private readonly rawListeners = new Set<(line: FramedLine) => void>();
  private readonly commandListeners = new Set<(text: string, origin: CommandOrigin) => void>();
  private readonly extraStatus = new Map<string, () => unknown>();

  constructor(private readonly d: QuarkNetAgentDeps) {
    this.now = d.now ?? Date.now;
    this.startedAt = this.now();
    this.reporter = d.reporter;
    this.localStore = d.localStore;
    this.store = d.store;
    this.reporter.attachStore(d.localStore);
    this.queries = d.config.startupQueries ?? DEFAULT_START_QUERIES;
    this.lastStatusInterval = d.config.statusIntervalMin;
    this.retryDelay = d.retryMinMs ?? 5000;
    this.finished = new Promise<void>((resolve) => {
      this.resolveFinished = resolve;
    });
    this.controller = new QuarkNetController({
      write: async (text) => {
        const src = this.source;
        if (src?.write === undefined)
          throw new Error("the device is not connected or cannot be written");
        await src.write(text);
      },
      onOutgoing: (text, origin) => this.onOutgoing(text, origin),
      onWriteFailed: (text, origin, error) => this.onWriteFailed(text, origin, error),
      onUnsolicited: (line) => this.onUnsolicited(line),
      onError: (error, command) => {
        this.reporter.report("warn", "quarknet-command-failed", error.message, { command });
      },
      now: this.now,
      ...(d.commandTimeoutMs === undefined ? {} : { timeoutMs: d.commandTimeoutMs }),
    });
    this.supervisor = new SourceSupervisor(
      {
        factory: d.factory,
        silenceMs: d.silenceWindowMs,
        now: this.now,
        ...(d.backoffMinMs === undefined ? {} : { backoffMinMs: d.backoffMinMs }),
        ...(d.backoffMaxMs === undefined ? {} : { backoffMaxMs: d.backoffMaxMs }),
      },
      {
        onConnected: (source) => this.onConnected(source),
        onChunk: (chunk, host, mono) => this.onChunk(chunk.bytes, host, mono),
        onLost: (reason, kind) => this.onLost(reason, kind),
        onSilent: (ms) =>
          this.reporter.raise(
            "device-silent",
            `device silent: no data for ${String(Math.round(ms / 1000))} s`,
          ),
        onRecovered: () => this.reporter.clear("device-silent"),
        onEnded: () => void this.onEnded(),
        onOpenFailed: (error, retryMs) => {
          this.reporter.report(
            "warn",
            "device-open-failed",
            `cannot open the device: ${error.message}`,
            {
              retryMs,
            },
          );
        },
        onHandlerError: (error) => {
          this.reporter.report("error", "handler-error", "unexpected error handling device data", {
            error: errorText(error),
          });
        },
      },
    );
  }

  // ── public API ─────────────────────────────────────────────────────────────────────────────

  get maintenanceMode(): boolean {
    return this.d.config.maintenanceMode;
  }

  get deviceType(): typeof QUARKNET_6000 {
    return QUARKNET_6000;
  }

  async start(): Promise<void> {
    this.closeStaleSessions();
    try {
      this.restarts = Number(this.localStore.getMeta("restarts") ?? "0") + 1;
      this.localStore.setMeta("restarts", String(this.restarts));
    } catch (error) {
      this.reporter.report("warn", "quarknet-restart-count-failed", errorText(error));
    }
    this.advanceTimer = setInterval(() => this.advanceMinutes(), ADVANCE_EVERY_MS);
    this.advanceTimer.unref();
    if (this.d.diskProbe !== undefined) {
      this.diskTimer = setInterval(
        () => void this.checkDisk(),
        this.d.diskIntervalMs ?? DEFAULT_DISK_INTERVAL_MS,
      );
      this.diskTimer.unref();
      await this.checkDisk();
    }
    this.supervisor.start();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.cancelRetry();
    // Supersede a start sequence that is still running, then end the session gracefully.
    this.epoch += 1;
    this.controller.abortAll("agent stopping");
    await this.enqueue(() => this.endSession("agent stopped", true, STOP_QUERIES_MAX_MS)).catch(
      (error: unknown) => {
        this.reporter.report("error", "quarknet-stop-failed", errorText(error));
      },
    );
    if (this.advanceTimer !== null) clearInterval(this.advanceTimer);
    this.advanceTimer = null;
    if (this.diskTimer !== null) clearInterval(this.diskTimer);
    this.diskTimer = null;
    await this.supervisor.stop();
    this.controller.abortAll("agent stopped");
    this.resolveFinished();
  }

  /**
   * Ends the session and starts one with `next` (applied and read back). Rejects when `next` is
   * invalid (the session is left alone), when the device is not connected, or when the start
   * sequence fails (the agent keeps retrying with the new configuration).
   */
  async reconfigure(next: QnSessionConfig, purpose: "science" | "calibration"): Promise<void> {
    const cfg = QnSessionConfigSchema.parse(next);
    planConfigCommands(cfg); // throws RangeError on an invalid configuration
    if (this.source === null) throw new Error("the device is not connected");
    await this.enqueue(async () => {
      await this.endSession("reconfigure", true, END_QUERIES_MAX_MS);
      this.override = { config: cfg, purpose };
      this.cancelRetry();
      const outcome = await this.startSequence("apply");
      if (outcome !== null) throw outcome;
      this.requireRunning();
    });
  }

  /** `startSequence` resolves `null` when it was superseded: the caller must not report success then. */
  private requireRunning(): void {
    if (this.session === null || this.phase !== "running") {
      throw new Error(
        "the new session did not start (superseded by a lost connection, a board reset or a stop)",
      );
    }
  }

  /**
   * Sends one console line. A known query stays in the current session. Any other command ends it
   * (reason `console command: ...`); the board's configuration is then read back and adopted by a
   * new session, so the command is never undone by re-sending the configured values.
   * (`CE` is sent after every start sequence, so a console `CD` does not keep counting off.)
   */
  async console(line: string): Promise<QnResponse | null> {
    const checked = validateConsoleLine(line);
    if (!checked.ok) throw new Error(checked.reason);
    if (this.source === null) throw new Error("the device is not connected");
    if (classifyCommand(checked.line) === "query") {
      return this.controller.send(checked.line, "manual");
    }
    return this.enqueue(async () => {
      await this.endSession(`console command: ${checked.line}`, true, END_QUERIES_MAX_MS);
      let response: QnResponse | null = null;
      let failure: unknown = null;
      try {
        response = await this.controller.send(checked.line, "manual");
      } catch (error) {
        failure = error;
      }
      const st = /^ST\s+\d+\s+(\d+)$/i.exec(checked.line);
      if (st !== null) this.lastStatusInterval = Math.max(1, Number(st[1]));
      this.cancelRetry();
      const outcome = await this.startSequence("adopt");
      if (failure !== null) throw failure;
      if (outcome !== null) throw outcome;
      this.requireRunning();
      return response;
    });
  }

  status(): QnStatus {
    const s = this.session;
    const builder = s?.builder;
    return {
      version: this.d.version,
      deviceId: this.d.deviceId,
      now: this.now(),
      startedAt: this.startedAt,
      connection: this.supervisor.status,
      phase: this.phase,
      session:
        s === null
          ? null
          : { id: s.id, purpose: s.purpose, startedAt: s.startedAt, config: s.config },
      clock: {
        hz: s?.clock.hz ?? null,
        offsetMs: this.offsetMs,
        source: this.offsetMs === null ? null : "gps",
      },
      gps: { valid: this.gpsValid, satellites: this.satellites },
      timing: {
        timedTriggers: this.timed,
        untimedTriggers: this.untimed,
        reason: this.untimedReason,
      },
      lastMinute: this.lastMinute,
      lastScalers: this.lastScalers,
      lastError: this.lastError,
      conditions: this.reporter.list(),
      triggers: this.triggers,
      orphanLines: this.assembler.orphanLines,
      discardedMinutes: this.discardedBase + (builder?.discarded ?? 0),
      gapMinutes: this.gapBase + (builder?.gapMinutes ?? 0),
      lateItems: this.lateBase + (builder?.late ?? 0),
      lateMinutes: [...this.lateMinutesBase, ...(builder?.lateMinutes ?? [])],
      rawLinesLost: this.rawLost,
      duplicateMinutes: this.duplicates,
      counterAnomalies: this.anomalies,
      malformedLines: this.malformed,
      maintenanceMode: this.d.config.maintenanceMode,
    };
  }

  /** Subscribes to every agent event; returns the unsubscribe function. */
  onEvent(fn: (e: QnAgentEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Subscribes to live scaler readings (one per `ST` line). */
  onScalers(fn: (e: QnScalerReading) => void): () => void {
    return this.onEvent((e) => {
      if (e.kind === "scalers") fn(e);
    });
  }

  /**
   * A tap on every command written to the board (after it was recorded in the raw layer), with its
   * origin: the CLI prints these so the user sees everything that is sent on their behalf.
   */
  onCommand(fn: (text: string, origin: CommandOrigin) => void): () => void {
    this.commandListeners.add(fn);
    return () => this.commandListeners.delete(fn);
  }

  /** A tap on every framed incoming line (raw mirror, bridge). */
  onRawLine(fn: (line: FramedLine) => void): () => void {
    this.rawListeners.add(fn);
    return () => this.rawListeners.delete(fn);
  }

  /** Lets the panel/bridge add their state to the status without the agent knowing them. */
  registerStatus(name: string, fn: () => unknown): void {
    this.extraStatus.set(name, fn);
  }

  /** The daemon's status document (panel, `muonhub-agent status`); the QuarkNet detail is under `quarknet`. */
  panelStatus(): AgentStatus {
    const now = this.now();
    const q = this.status();
    const counts = this.localStore.outboxCounts();
    const bridge = this.extraStatus.get("bridge")?.() as
      { state: string; clients: number } | undefined;
    const panel = this.extraStatus.get("panel")?.() as { state: string } | undefined;
    const last = this.lastMinute;
    return {
      version: this.d.version,
      startedAt: this.startedAt,
      restarts: this.restarts,
      now,
      device: {
        description: this.supervisor.description,
        baud: this.supervisor.baud,
        label: deviceLabel(this.supervisor.status),
        lastDataAt: this.supervisor.lastDataAt === 0 ? null : this.supervisor.lastDataAt,
        synthetic: this.d.synthetic === true,
      },
      deviceType: { id: QUARKNET_6000.id, version: QUARKNET_6000.version },
      streamId: null,
      session:
        q.session === null
          ? null
          : {
              id: q.session.id,
              startedAt: q.session.startedAt,
              counters: {
                completeMinutes: this.session?.minutesStored ?? 0,
                discardedPartialMinutes: this.session?.builder.discarded ?? 0,
                quarantinedLines: q.malformedLines,
                eventIdGaps: 0,
                quarantinedRecords: 0,
                clockAnomalies: q.counterAnomalies,
                droppedLiveBatches: 0,
                droppedHeartbeats: 0,
                parkedItems: counts.parked,
                restarts: this.restarts,
              },
            },
      lastMinute: last === null ? null : { ts: last.ts, n: last.coincidences, liveSource: "none" },
      rawRatePerMin: last?.coincidences ?? null,
      heldMinutes: 0,
      queue: { pending: counts.pending, parked: counts.parked, oldestParkedAgeMs: null },
      parkedAlarm: false,
      sync: {
        label: "cloud sync is not available for this device type yet - data stored locally",
        signedIn: false,
        paused: false,
        lastSuccessAt: null,
        lastRejected: null,
        rejectedCount: 0,
      },
      live: { droppedLiveBatches: 0, droppedHeartbeats: 0, pruneErrors: 0, lastHeartbeatAt: null },
      clock:
        q.clock.offsetMs === null
          ? { synchronized: false, source: "no GPS time yet", offsetMs: 0, holding: false }
          : {
              synchronized: Math.abs(q.clock.offsetMs) <= MINUTE_LAG_MS,
              source: "gps",
              offsetMs: q.clock.offsetMs,
              holding: false,
            },
      disk: { freeBytes: this.diskFree, level: this.diskLevel },
      rawLines: this.localStore.rawLineCount(),
      conditions: this.reporter.list(),
      panel: { enabled: panel !== undefined, state: panel?.state ?? "off" },
      bridge: {
        enabled: bridge !== undefined,
        state: bridge?.state ?? "off",
        clients: bridge?.clients ?? 0,
      },
      quarknet: q,
    };
  }

  /** What the panel's outbox page needs (nothing is queued for upload by this device type yet). */
  outbox(): { parked: () => ReturnType<LocalStore["parkedItems"]>; retryAll: () => number } {
    return {
      parked: () => this.localStore.parkedItems(500),
      retryAll: () => this.localStore.unparkAll(),
    };
  }

  // ── source handlers ────────────────────────────────────────────────────────────────────────

  private onConnected(source: AgentLineSource): void {
    this.source = source;
    this.epoch += 1;
    this.framer = new LineFramer();
    this.openHost = null;
    this.stMode = null;
    this.pendingStatus = null;
    this.cancelRetry();
    this.retryDelay = this.d.retryMinMs ?? 5000;
    this.reporter.report("info", "device-connected", `connected to ${this.d.factory.description}`);
    void this.enqueue(() => this.startSequence("apply")).catch((error: unknown) => {
      this.reporter.report("error", "quarknet-start-failed", errorText(error));
    });
  }

  private onChunk(bytes: Uint8Array, host: number, mono: bigint): void {
    if (this.reporter.has("device-silent")) this.reporter.clear("device-silent");
    const lines = this.framer.push(bytes, host, mono.toString());
    if (lines.length === 0) return;
    const sessionId = this.session?.id ?? null;
    // A line the raw layer could not take is never derived from (ADR-006): it is counted as lost.
    const stored = this.appendRaw(
      lines.map((l) => ({
        deviceId: this.d.deviceId,
        sessionId,
        hostTs: l.hostTs,
        monotonicNs: l.monotonicNs,
        text: l.text,
        byteLength: l.byteLength,
        flags: l.flags,
        ...(l.rawBytes === undefined ? {} : { rawBytes: l.rawBytes }),
      })),
    );
    if (!stored) return;
    for (const line of lines) {
      for (const fn of this.rawListeners) {
        try {
          fn(line);
        } catch (error) {
          this.reporter.report("warn", "tap-failed", "a raw-line listener failed", {
            error: errorText(error),
          });
        }
      }
      this.noteLineTime(line.hostTs);
      try {
        this.controller.feed(line.text);
      } catch (error) {
        this.reporter.report("error", "quarknet-line-failed", "could not process a line", {
          error: errorText(error),
        });
      }
    }
  }

  private onLost(reason: string, kind: "error" | "silence" | "closed"): void {
    const lastData = this.supervisor.lastDataAt;
    this.source = null;
    this.epoch += 1;
    this.framer.discardPending();
    this.cancelRetry();
    this.phase = "idle";
    this.controller.abortAll("connection lost");
    this.reporter.report("error", "device-lost", `device lost (${kind}): ${reason}`, { kind });
    void this.enqueue(() =>
      this.endSession(`connection lost (${kind}): ${reason}`, false, 0, lastData),
    ).catch((error: unknown) => {
      this.reporter.report("error", "quarknet-end-failed", errorText(error));
    });
  }

  private async onEnded(): Promise<void> {
    this.source = null;
    this.epoch += 1;
    await this.enqueue(() => this.endSession("source ended", false, 0)).catch((error: unknown) => {
      this.reporter.report("error", "quarknet-end-failed", errorText(error));
    });
    this.resolveFinished();
  }

  // ── raw layer ──────────────────────────────────────────────────────────────────────────────

  private onOutgoing(text: string, origin: CommandOrigin): void {
    const st = /^ST\s+(\d+)\s+\d+$/i.exec(text);
    if (st !== null) this.stMode = Number(st[1]);
    if (classifyCommand(text) !== "query") this.lastConfigCmdAt = this.now();
    // `RB` resets the counters: the next periodic row covers RB -> its display, not the time since
    // the previous display (ADR-006: counts carry their live time).
    const ses = this.session;
    if (/^RB$/i.test(text.trim()) && ses !== null && !ses.closing) {
      ses.lastScalerAt = this.now();
      ses.received = 0;
      ses.lastDisplay = null;
      ses.resetByRb = true;
    }
    // A command that cannot be recorded is not sent: the controller rejects it (see its onOutgoing).
    const recorded = this.appendRaw([
      {
        deviceId: this.d.deviceId,
        sessionId: this.session?.id ?? null,
        hostTs: this.now(),
        monotonicNs: process.hrtime.bigint().toString(),
        text,
        byteLength: Buffer.byteLength(text) + 1,
        flags: RAW_FLAG_OUTGOING | (origin === "manual" ? RAW_FLAG_MANUAL : 0),
      },
    ]);
    if (!recorded) throw new Error(`raw store failed: "${text}" was not sent to the board`);
    if (origin === "manual") {
      this.reporter.report("info", "quarknet-console", `console command: ${text}`);
    }
    for (const fn of this.commandListeners) {
      try {
        fn(text, origin);
      } catch (error) {
        this.reporter.report("warn", "quarknet-command-listener", errorText(error));
      }
    }
  }

  /**
   * Stores rows in the raw layer. Returns false when they could not be stored: the caller must
   * then not derive anything from them. A failing raw store stops acquisition (as the CosmicWatch
   * pipeline does): the lines are counted in `rawLinesLost`, `raw-store-failed` is raised, the
   * session ends and the source stops; the disk check resumes it when the store works again.
   */
  private appendRaw(rows: RawLineRow[]): boolean {
    if (this.rawFailed) {
      this.rawLost += rows.length;
      return false;
    }
    try {
      this.localStore.appendRawLines(rows);
      return true;
    } catch (error) {
      this.rawLost += rows.length;
      this.rawFailed = true;
      this.haltStorage(
        "raw-store-failed",
        `raw store failed (${String(rows.length)} lines not stored): ${errorText(error)}`,
      );
      return false;
    }
  }

  /** Stops acquisition cleanly: session ended with the reason, source stopped, condition raised. */
  private haltStorage(code: "raw-store-failed" | "storage-stopped", reason: string): void {
    if (this.storageHalted || this.stopping) return;
    this.storageHalted = true;
    this.cancelRetry();
    this.epoch += 1;
    this.phase = "error";
    const failure: QnError = { at: this.now(), code, message: reason };
    this.lastError = failure;
    this.reporter.raise(code, `acquisition stopped: ${reason}`);
    this.emit({ kind: "error", error: failure });
    this.controller.abortAll(reason);
    void this.enqueue(async () => {
      try {
        await this.endSession(reason, false, 0, this.lastHostTs);
      } catch (error) {
        // The store may be unusable: the session stays open there and the next start closes it.
        this.session = null;
        this.reporter.report("error", "quarknet-end-failed", errorText(error));
      }
      await this.supervisor.stop();
    }).catch((error: unknown) => {
      this.reporter.report("error", "quarknet-end-failed", errorText(error));
    });
  }

  private async checkDisk(): Promise<void> {
    const probe = this.d.diskProbe;
    const limits = this.d.disk;
    if (probe === undefined || limits === undefined) return;
    let free: number;
    try {
      free = await probe.freeBytes();
    } catch (error) {
      this.reporter.report("warn", "disk-probe-failed", "cannot read free disk space", {
        error: errorText(error),
      });
      return;
    }
    this.diskFree = free;
    const unreadable = probe.unreadable?.() ?? [];
    const paths = unreadable.map((u) => u.path).join(", ");
    // A changed set of drives renews the condition, so its message names the drives now unread.
    if (paths !== this.unreadableDrives) this.reporter.clear("disk-watch-unreadable");
    this.unreadableDrives = paths;
    if (unreadable.length > 0)
      this.reporter.raise(
        "disk-watch-unreadable",
        `cannot read the free space of ${paths}; that drive is not guarded (check disk.watch)`,
        { drives: unreadable },
      );
    const level = classifyDisk(free, limits.lowBytes, limits.floorBytes);
    this.diskLevel = level;
    if (level === "ok") this.reporter.clear("disk-low");
    else
      this.reporter.raise("disk-low", `disk low: ${String(Math.round(free / 1e6))} MB free`, {
        free,
      });
    if (level === "floor") {
      this.haltStorage(
        "storage-stopped",
        `disk below the hard floor: ${String(Math.round(free / 1e6))} MB free`,
      );
    } else if (level === "ok" && this.storageHalted && !this.stopping) {
      this.tryResume();
    }
  }

  private tryResume(): void {
    try {
      this.localStore.setMeta("resume-probe", String(this.now()));
    } catch (error) {
      this.reporter.report("warn", "resume-failed", "the local store is still not writable", {
        error: errorText(error),
      });
      return;
    }
    this.storageHalted = false;
    this.rawFailed = false;
    this.reporter.clear("raw-store-failed");
    this.reporter.clear("storage-stopped");
    this.lastError = null;
    this.phase = "idle";
    this.supervisor.start();
    this.reporter.report(
      "info",
      "quarknet-acquisition-resumed",
      "storage available again; acquisition resumed",
    );
  }

  private onWriteFailed(text: string, origin: CommandOrigin, error: Error): void {
    // The command was recorded as outgoing before the write: a second row says it never reached the board.
    this.appendRaw([
      {
        deviceId: this.d.deviceId,
        sessionId: this.session?.id ?? null,
        hostTs: this.now(),
        monotonicNs: process.hrtime.bigint().toString(),
        text,
        byteLength: Buffer.byteLength(text) + 1,
        flags:
          RAW_FLAG_OUTGOING | RAW_FLAG_WRITE_FAILED | (origin === "manual" ? RAW_FLAG_MANUAL : 0),
      },
    ]);
    this.reporter.report(
      "error",
      "quarknet-write-failed",
      `the write of "${text}" to the device failed; it did not reach the board`,
      { command: text, origin, error: error.message },
    );
  }

  /** Remembers the host time of each received line (the previous one is the "last seen alive" time). */
  private noteLineTime(host: number): void {
    const s = this.session;
    if (s !== null && !s.closing && s.counting && this.phase === "running") {
      // The board is expected to speak at least once per status interval (the periodic ST).
      const quietMs = Math.max(90_000, 1.5 * s.config.statusIntervalMin * 60_000);
      const prev = Math.max(this.lastHostTs, s.countingSince);
      if (host - prev > quietMs) {
        s.builder.gap(this.tl(prev), this.tl(host));
        this.reporter.report(
          "warn",
          "quarknet-board-silent",
          `no line from the board for ${String(Math.round((host - prev) / 1000))} s; no minute is recorded for that span`,
        );
      }
    }
    this.prevHostTs = this.lastHostTs;
    this.lastHostTs = host;
  }

  /** Host time on the minute timeline: shifted to GPS time when the host clock is far from it. */
  private tl(host: number): number {
    const o = this.offsetMs;
    return o !== null && Math.abs(o) > MINUTE_LAG_MS ? host + o : host;
  }

  /** Runs `fn` at most once per THROTTLE_MS for `key` (a flood of one failure is one event). */
  private throttled(key: string, fn: () => void): void {
    const at = this.now();
    const last = this.throttle.get(key);
    if (last !== undefined && at - last < THROTTLE_MS) return;
    this.throttle.set(key, at);
    fn();
  }

  // ── unsolicited lines ──────────────────────────────────────────────────────────────────────

  private onUnsolicited(line: QnLine): void {
    try {
      if (line.kind === "event") this.handleEvent(line.words);
      else if (line.kind === "response") this.onResponse(line.response);
      else if (line.kind === "malformed") this.onMalformed(line.text, line.reason);
      this.noteLate();
    } catch (error) {
      this.throttled("derive-failed", () =>
        this.reporter.report(
          "error",
          "quarknet-derive-failed",
          "could not derive rows from a line",
          {
            error: errorText(error),
          },
        ),
      );
    }
  }

  private handleEvent(w: EventWords): void {
    const s = this.session;
    if (w.trigger === 0 && w.pps === 0 && w.edges.every((e) => e === 0)) {
      // Initialising line: the board was reset. Not data.
      this.onResetLine();
      return;
    }
    if (s === null || s.closing) return; // between sessions: kept in the raw layer only
    const host = this.lastHostTs;
    if (this.counterJumped(s, w, host)) return;
    this.gpsValid = w.gpsValid;
    this.satellites = w.satellites;
    s.clock.observe(w.pps, host);
    const starts = ((w.edges[0] as number) & 0x80) !== 0;
    for (const t of this.assembler.push(w, s.clock.tickNs))
      this.storeTrigger(s, t, this.openHost ?? host);
    if (starts) {
      this.openHost = host;
      s.received += 1;
    }
    this.storeOrphans(s, host);
  }

  /**
   * FR2 Integrity: the trigger counter (word 1) and the 1PPS counter (word 10) only run forward and
   * wrap at 2^32 (a rollover is not a reset). Between two lines less than a minute apart on the host
   * clock the counter cannot advance by much more than the host time: if it did (a jump back, or to
   * an unrelated value) the board was reset without `00000000` lines, and the session ends.
   * Lines that arrive late (host time not increasing) are not compared.
   */
  private counterJumped(s: ActiveSession, w: EventWords, host: number): boolean {
    const hz = s.clock.hz ?? NOMINAL_CPLD_HZ;
    const ahead = (prev: { v: number; host: number } | null, v: number): boolean => {
      if (prev === null) return false;
      const gap = host - prev.host;
      if (gap < 0 || gap > COUNTER_MAX_GAP_MS) return false;
      return (((v - prev.v) >>> 0) / hz) * 1000 > gap + COUNTER_TOLERANCE_MS;
    };
    const trig = ahead(s.lastTrigger, w.trigger);
    const pps = s.lastPps !== null && w.pps !== s.lastPps.v && ahead(s.lastPps, w.pps);
    if (trig || pps) {
      this.anomalies += 1;
      this.restartSession(
        "counter discontinuity",
        "quarknet-counter-discontinuity",
        `${trig ? "trigger" : "1PPS"} counter jumped without a reset (previous ${hex8(trig ? (s.lastTrigger?.v ?? 0) : (s.lastPps?.v ?? 0))}, now ${hex8(trig ? w.trigger : w.pps)}); the session ends`,
      );
      return true;
    }
    s.lastTrigger = { v: w.trigger, host };
    if (s.lastPps === null || w.pps !== s.lastPps.v) s.lastPps = { v: w.pps, host };
    return false;
  }

  private storeOrphans(s: ActiveSession, host: number): void {
    const orphans = this.assembler.takeOrphans();
    if (orphans.length === 0) return;
    this.store.insertOrphan(s.id, host, orphans);
    if (s.counting) for (let i = 0; i < orphans.length; i++) s.builder.addOrphan(this.tl(host));
  }

  /** Running median of (GPS - host) over timed triggers; raises a condition when the clocks disagree. */
  private noteOffset(gpsMs: number, hostMs: number): void {
    this.offsets.push(gpsMs - hostMs);
    if (this.offsets.length > OFFSET_SAMPLES) this.offsets.shift();
    if (this.offsets.length < OFFSET_MIN_SAMPLES) return;
    const sorted = [...this.offsets].sort((a, b) => a - b);
    this.offsetMs = sorted[Math.floor(sorted.length / 2)] as number;
    const off = Math.abs(this.offsetMs);
    if (off > MINUTE_LAG_MS) {
      this.reporter.raise(
        "quarknet-host-clock-offset",
        `the host clock is ${(Math.abs(this.offsetMs) / 1000).toFixed(1)} s ${this.offsetMs < 0 ? "ahead of" : "behind"} GPS time; minutes are closed on GPS time (fix the host clock: NTP)`,
        { offsetMs: this.offsetMs },
      );
    } else if (off <= MINUTE_LAG_MS / 2) {
      this.reporter.clear("quarknet-host-clock-offset");
    }
  }

  private storeTrigger(s: ActiveSession, t: AssembledTrigger, hostTs: number): void {
    const first = t.words[0] as EventWords;
    // Whole milliseconds: the words stay in the row, so nothing finer is lost.
    const exact = eventGpsTimeMs(first, s.clock.hz);
    const gpsMs = exact === null ? null : Math.round(exact);
    this.store.insertTrigger(s.id, {
      seq: s.seq++,
      hostTs,
      gpsMs,
      multiplicity: t.multiplicity,
      channels: t.channels,
      words: t.words,
      truncated: t.truncated,
      decoderVersion: DECODER_VERSION,
    });
    if (s.counting) {
      this.noteStall(s, gpsMs ?? this.tl(hostTs), gpsMs === null ? "host" : "gps", first.trigger);
      s.builder.addTrigger(gpsMs, gpsMs === null ? this.tl(hostTs) : hostTs);
    }
    this.triggers += 1;
    if (gpsMs !== null) this.noteOffset(gpsMs, hostTs);
    if (gpsMs === null) {
      this.untimed += 1;
      this.untimedReason = !first.gpsValid
        ? `GPS has no valid fix (${String(first.satellites)} satellites)`
        : s.clock.hz === null
          ? "CPLD clock not measured yet"
          : first.ppsOutOfTolerance
            ? "1PPS outside tolerance"
            : "GPS time could not be computed";
    } else {
      this.timed += 1;
      this.untimedReason = null;
    }
  }

  /** A pause no real decrease could make (see daq-check.ts): the minutes it touches are not recorded. */
  private noteStall(s: ActiveSession, at: number, clock: "gps" | "host", word: number): void {
    const mean = s.stall.meanMs;
    const from = s.stall.observe(at, clock);
    const prevWord = s.lastStoredWord;
    s.lastStoredWord = word;
    if (this.reporter.has("quarknet-no-coincidences"))
      this.reporter.clear("quarknet-no-coincidences");
    if (from === null) return;
    s.builder.gap(from, at);
    const pauseMs = at - from;
    const boardMs =
      prevWord === null
        ? null
        : (((word - prevWord) >>> 0) / (s.clock.hz ?? NOMINAL_CPLD_HZ)) * 1000;
    // The board's counter wraps every 171.8 s: longer pauses cannot be compared with it.
    const late = boardMs !== null && pauseMs < 160_000 && boardMs < pauseMs - 2000;
    this.reporter.report(
      "warn",
      "quarknet-daq-stall",
      `no coincidence for ${(pauseMs / 1000).toFixed(1)} s (normally one every ${((mean ?? 0) / 1000).toFixed(2)} s): ` +
        (late
          ? "by the board's clock the events were on time and reached the computer late"
          : "by the board's clock there were none either, or they were lost") +
        "; the minutes it touches are not recorded",
      { from, to: at },
    );
  }

  private onMalformed(text: string, reason: string): void {
    this.malformed += 1;
    const looksLikeEvent = /^[0-9A-Fa-f]{8}\s+\S/.test(text) && text.split(/\s+/).length >= 8;
    if (looksLikeEvent) {
      const s = this.session;
      if (s !== null && !s.closing) {
        for (const t of this.assembler.markMalformed())
          this.storeTrigger(s, t, this.openHost ?? this.lastHostTs);
        this.openHost = null;
      }
      this.throttled("malformed-event", () =>
        this.reporter.report(
          "warn",
          "quarknet-malformed-event",
          `event-looking line failed to decode: ${reason}`,
          {
            malformedLines: this.malformed,
          },
        ),
      );
    }
  }

  private onResponse(r: QnResponse): void {
    const host = this.lastHostTs;
    if (r.type === "status") {
      this.gpsValid = r.gpsValid;
      this.satellites = r.satellites;
      // An earlier ST that never got its DS: the counters were reset at that display anyway.
      if (this.pendingStatus !== null) this.dropPendingStatus();
      this.pendingStatus = { at: host, r, received: this.session?.received ?? 0 };
      this.emit({
        kind: "status-report",
        sessionId: this.session?.id ?? null,
        at: host,
        resets: this.stMode === 3,
      });
      const s = this.session;
      if (s !== null && !s.closing && s.counting)
        s.builder.addEnv(this.tl(host), r.pressureMbar, r.temperatureC);
    } else if (r.type === "gps") {
      this.gpsValid = r.valid;
      this.satellites = r.satellites;
    } else if (r.type === "scalers" && r.cpldTime === undefined) {
      const st = this.pendingStatus;
      this.pendingStatus = null;
      if (st !== null && host - st.at <= PAIR_WINDOW_MS) this.onScalerRow(r.s, host, st);
      else {
        // The counters were reset at this display (`ST 3`): the next row starts here, and an ST
        // that was left waiting too long is a missed pair as well.
        const s = this.session;
        if (s !== null && !s.closing) {
          s.lastScalerAt = host;
          s.received = 0;
          s.lastDisplay = null;
        }
        this.emit({ kind: "unpaired-scalers", sessionId: s?.id ?? null, at: host });
        this.throttled("unpaired-scalers", () =>
          this.reporter.report(
            "warn",
            "quarknet-unpaired-scalers",
            "a DS line came without its ST line",
          ),
        );
      }
    } else if (r.type === "error") {
      this.onBoardError(r.text);
    }
  }

  /** An ST line whose DS never came: the next interval starts at that ST, not at the one before. */
  private dropPendingStatus(): void {
    const st = this.pendingStatus;
    this.pendingStatus = null;
    if (st === null) return;
    const s = this.session;
    if (s !== null && !s.closing) {
      s.lastScalerAt = st.at;
      // The board reset its counters at the ST: what came after it belongs to the next interval.
      s.received = Math.max(0, s.received - st.received);
      s.lastDisplay = st.r;
    }
    this.emit({ kind: "unpaired-scalers", sessionId: s?.id ?? null, at: st.at });
    this.throttled("unpaired-status", () =>
      this.reporter.report(
        "warn",
        "quarknet-unpaired-status",
        "an ST line came without its DS line; the scaler row for that display is missing",
      ),
    );
  }

  /** The board said "Syntax Err?" with no command waiting for it. */
  private onBoardError(text: string): void {
    this.reporter.report(
      "warn",
      "quarknet-board-error",
      `the board answered "${text.trim()}" with no command pending`,
    );
    const s = this.session;
    if (
      this.phase === "running" &&
      s !== null &&
      !s.closing &&
      this.now() - this.lastConfigCmdAt <= 1000
    ) {
      // Right after CE or a configuration command: the board did not take it, so counting cannot be trusted.
      const error = new Error(
        `the board answered "${text.trim()}" right after a configuration command`,
      );
      s.closing = true;
      this.epoch += 1;
      this.controller.abortAll("board error");
      void this.enqueue(async () => {
        await this.endSession(`start failed: ${error.message}`, false, 0);
        this.failStart(error, false);
      }).catch((e: unknown) => {
        this.reporter.report("error", "quarknet-start-failed", errorText(e));
      });
    }
  }

  private onScalerRow(
    s5: [number, number, number, number, number],
    host: number,
    st: { r: BoardDisplay; received: number },
  ): void {
    const display = st.r;
    const s = this.session;
    if (s === null || s.closing) return;
    // `ST 3` resets the counters after each display; the first row after a start reports the
    // counts since an earlier, unknown reset, so it is a running total (resetBefore false).
    const first = s.lastScalerAt === null;
    const resetBefore = !first && (this.stMode === 3 || s.resetByRb);
    const boardSeconds =
      resetBefore && !s.resetByRb && s.lastDisplay !== null
        ? boardIntervalSeconds(s.lastDisplay, display, s.clock.hz ?? NOMINAL_CPLD_HZ)
        : null;
    s.lastDisplay = this.stMode === 3 ? display : null;
    s.resetByRb = false;
    const interval: ScalerInterval = {
      startMs: first ? s.stSentAt : (s.lastScalerAt as number),
      endMs: host,
      s: s5,
      source: "ST",
      resetBefore,
      // Events up to the ST, when the board latched and reset its counters.
      ...(resetBefore && s.purpose === "science"
        ? { received: Math.min(st.received, s.received) }
        : {}),
      ...(boardSeconds === null ? {} : { boardSeconds }),
    };
    s.received = Math.max(0, s.received - st.received);
    s.lastScalerAt = host;
    if (interval.endMs <= interval.startMs) {
      this.reporter.report(
        "warn",
        "quarknet-scaler-interval",
        "scaler row with no elapsed time skipped",
      );
      return;
    }
    this.store.insertScalerInterval(s.id, interval);
    if (checkScalers(s5[4], interval.received ?? null) === "lost") {
      this.reporter.report(
        "warn",
        "quarknet-events-lost",
        `the board counted ${String(s5[4])} coincidences but ${String(interval.received)} events arrived: ` +
          "a fault between the board and the computer, not a change of the rate",
        { startMs: interval.startMs, endMs: interval.endMs },
      );
    }
    // The board's clock when it is known: exact whole seconds, no host-clock jitter.
    const minutes = (boardSeconds ?? (interval.endMs - interval.startMs) / 1000) / 60;
    const reading: QnScalerReading = {
      sessionId: s.id,
      interval,
      ratesPerMin: resetBefore ? s5.map((c) => c / minutes) : null,
      sigmaPerMin: resetBefore ? s5.map((c) => Math.sqrt(c) / minutes) : null,
    };
    this.lastScalers = reading;
    this.emit({ kind: "scalers", ...reading });
  }

  /** One `00000000` initialising line (a power-up sends several at once: handled once per burst). */
  private onResetLine(): void {
    const at = this.lastHostTs;
    const inBurst = at >= this.lastResetAt && at - this.lastResetAt < RESET_BURST_MS;
    this.lastResetAt = at;
    if (inBurst || this.stopping || this.source === null) return;
    // Also while the start sequence runs: the board it was talking to is no longer the same.
    if (this.phase !== "running" && this.phase !== "starting") return;
    if (this.session?.closing === true) return;
    this.anomalies += 1;
    // The board was off (or deaf) after the last line it sent before the reset.
    this.restartSession(
      "board reset",
      "quarknet-board-reset",
      "the board was reset (initialising lines)",
      this.prevHostTs,
    );
  }

  /** Ends the session now (reason) and runs a new start sequence; `lostAfter` marks silence before it. */
  private restartSession(reason: string, code: string, message: string, lostAfter?: number): void {
    this.reporter.report("warn", code, message);
    const s = this.session;
    if (s !== null) s.closing = true;
    this.epoch += 1;
    this.controller.abortAll(reason);
    void this.enqueue(async () => {
      await this.endSession(reason, false, 0, lostAfter);
      if (this.source !== null && !this.stopping && !this.storageHalted)
        await this.startSequence("apply");
    }).catch((error: unknown) => {
      this.reporter.report("error", "quarknet-start-failed", errorText(error));
    });
  }

  // ── sessions ───────────────────────────────────────────────────────────────────────────────

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.chain.then(op);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private closeStaleSessions(): void {
    for (const s of this.store.openSessions()) {
      // The agent was not recording after the newest thing it stored: end the session there.
      const endAt = Math.max(s.startedAt, this.store.lastActivityAt(s.id) ?? s.startedAt);
      this.store.endSession(
        s.id,
        endAt,
        "agent restarted: the previous run did not close this session",
      );
      this.reporter.report(
        "warn",
        "quarknet-stale-session",
        `closed session ${s.id} left open by a previous run`,
      );
    }
  }

  private step(epoch: number, command: string): Promise<QnResponse | null> {
    if (epoch !== this.epoch || this.stopping) return Promise.reject(new StartAborted(command));
    return this.controller.send(command, "agent");
  }

  /**
   * The start sequence. Resolves `null` when the session is running, or the error that stopped it
   * (already reported, with a retry scheduled). A sequence superseded by a disconnect, reset or
   * stop resolves `null` without reporting.
   */
  private async startSequence(mode: "apply" | "adopt"): Promise<Error | null> {
    if (this.source === null || this.stopping) return null;
    const epoch = this.epoch;
    this.phase = "starting";
    this.retryMode = mode;
    let inserted: QnSession | null = null;
    try {
      await this.step(epoch, "CD");
      const answers = new Map<string, QnResponse | null>();
      for (const q of this.queries) answers.set(q.trim().toUpperCase(), await this.step(epoch, q));
      const dc = answers.get("DC") ?? (await this.step(epoch, "DC"));
      const tl = answers.get("TL") ?? (await this.step(epoch, "TL"));
      const board = boardView(dc, tl);

      let target: { config: QnSessionConfig; purpose: "science" | "calibration" };
      let config: QnSessionConfig;
      let stSentAt = this.now();
      if (mode === "apply") {
        target = this.resolveTarget(board);
        const commands = planConfigCommands(target.config);
        for (const c of commands) await this.step(epoch, c);
        stSentAt = this.now();
        const dc2 = await this.step(epoch, "DC");
        const tl2 = await this.step(epoch, "TL");
        const after = boardView(dc2, tl2);
        this.verify(target.config, commands, dc2, after);
        config = this.configFromBoard(after, target.config.origin, target.config.statusIntervalMin);
      } else {
        target = {
          config: this.configFromBoard(board, "manual", this.lastStatusInterval),
          purpose: this.lastPurpose,
        };
        config = target.config;
      }
      if (epoch !== this.epoch || this.stopping) throw new StartAborted("session");

      const at = this.now();
      const session: QnSession = {
        id: (this.d.newSessionId ?? newId)(),
        deviceId: this.d.deviceId,
        startedAt: at,
        purpose: target.purpose,
        config,
      };
      this.store.insertSession(session);
      inserted = session;
      const builder = new QnMinuteBuilder({ deviceId: this.d.deviceId, sessionId: session.id });
      this.assembler.setMaxSpanTicks(spanTicksForGate(config.gateTicks));
      this.session = {
        id: session.id,
        purpose: session.purpose,
        startedAt: at,
        config,
        builder,
        clock: new CpldClock(),
        seq: 0,
        lastScalerAt: null,
        resetByRb: false,
        stSentAt,
        counting: false,
        countingSince: at,
        minutesStored: 0,
        lastTrigger: null,
        lastPps: null,
        received: 0,
        lastDisplay: null,
        stall: new StallDetector(),
        lastStoredWord: null,
        closing: false,
      };
      this.openHost = null;
      this.pendingStatus = null;
      this.lastPurpose = session.purpose;
      this.lastStatusInterval = config.statusIntervalMin;
      this.emit({ kind: "session-start", session });
      await this.step(epoch, "CE");

      // Coverage starts when the board acknowledged CE (not when the sequence began): the first
      // partial minute is discarded from here. A calibration session has no minutes: the board
      // sends no events after the `RB` of each point, and that silence is not zero (ADR-006).
      const active = this.session as ActiveSession | null;
      if (active !== null && active.id === session.id && session.purpose === "science") {
        active.counting = true;
        active.countingSince = this.now();
        builder.advance(this.tl(active.countingSince));
      }
      this.phase = "running";
      this.lastError = null;
      this.reporter.clear("quarknet-start-failed");
      this.reporter.clear("quarknet-config-mismatch");
      this.retryDelay = this.d.retryMinMs ?? 5000;
      this.reporter.report(
        "info",
        "quarknet-session-started",
        `session ${session.id} started (${session.purpose})`,
        {
          origin: config.origin,
        },
      );
      return null;
    } catch (error) {
      if (error instanceof StartAborted || epoch !== this.epoch || this.stopping) {
        if (inserted !== null && this.session?.id === inserted.id) {
          await this.endSession("start superseded", false, 0);
        }
        return null;
      }
      const err = error instanceof Error ? error : new Error(String(error));
      if (inserted !== null && this.session?.id === inserted.id) {
        await this.endSession(`start failed: ${err.message}`, false, 0);
      }
      this.failStart(err, error instanceof ConfigMismatch);
      return err;
    }
  }

  private failStart(error: Error, mismatch: boolean): void {
    const code = mismatch ? "quarknet-config-mismatch" : "quarknet-start-failed";
    const failure: QnError = { at: this.now(), code, message: error.message };
    this.lastError = failure;
    this.phase = "error";
    const other = mismatch ? "quarknet-start-failed" : "quarknet-config-mismatch";
    this.reporter.clear(other);
    const message = `session start failed, counting not enabled: ${error.message}`;
    if (this.reporter.has(code)) this.reporter.report("error", code, message);
    else this.reporter.raise(code, message);
    this.emit({ kind: "error", error: failure });
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    this.cancelRetry();
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.d.retryMaxMs ?? 300_000, delay * 2);
    const epoch = this.epoch;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (epoch !== this.epoch || this.stopping || this.source === null || this.phase !== "error")
        return;
      void this.enqueue(() => this.startSequence(this.retryMode)).catch((error: unknown) => {
        this.reporter.report("error", "quarknet-start-failed", errorText(error));
      });
    }, delay);
    this.retryTimer.unref();
  }

  private cancelRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** The configuration to apply: a `reconfigure` override, else agent config over the board's own values. */
  private resolveTarget(board: BoardView): {
    config: QnSessionConfig;
    purpose: "science" | "calibration";
  } {
    if (this.override !== null) return this.override;
    const c = this.d.config;
    const given =
      c.activeChannels !== undefined ||
      c.fold !== undefined ||
      c.gateTicks !== undefined ||
      c.thresholdsMv !== undefined;
    const thresholds = KEYS.map((k, i) => c.thresholdsMv?.[k] ?? (board.thresholds[i] as number));
    const calibration = this.store.latestCalibration(this.d.deviceId);
    let calibrated = false;
    if (calibration !== null) {
      KEYS.forEach((_, i) => {
        const p = calibration.parameters[`thresholdCh${String(i)}Mv`];
        if (p !== undefined) {
          thresholds[i] = Math.round(p.value);
          calibrated = true;
        }
      });
    }
    return {
      purpose: "science",
      config: {
        activeChannels: c.activeChannels ?? board.activeChannels,
        fold: c.fold ?? board.fold,
        gateTicks: c.gateTicks ?? board.gateTicks,
        thresholdsMv: {
          "0": thresholds[0] as number,
          "1": thresholds[1] as number,
          "2": thresholds[2] as number,
          "3": thresholds[3] as number,
        },
        statusIntervalMin: c.statusIntervalMin,
        origin: calibrated ? "calibration" : given ? "manual" : "default",
      },
    };
  }

  private configFromBoard(
    b: BoardView,
    origin: QnSessionConfig["origin"],
    statusIntervalMin: number,
  ): QnSessionConfig {
    return {
      activeChannels: b.activeChannels,
      fold: b.fold,
      gateTicks: b.gateTicks,
      thresholdsMv: {
        "0": b.thresholds[0],
        "1": b.thresholds[1],
        "2": b.thresholds[2],
        "3": b.thresholds[3],
      },
      statusIntervalMin,
      origin,
    };
  }

  /** The read-back must show what was sent: C0 (channels, fold), the gate, and each active threshold. */
  private verify(
    cfg: QnSessionConfig,
    commands: string[],
    dc: QnResponse | null,
    after: BoardView,
  ): void {
    const problems: string[] = [];
    const wc = commands.find((c) => c.startsWith("WC 00 "));
    const sentC0 = wc === undefined ? null : parseInt(wc.slice(6), 16);
    const c0 = dc?.type === "control" ? dc.c[0] : null;
    if (sentC0 !== null && c0 !== null && (c0 & 0x3f) !== sentC0) {
      problems.push(
        `C0 sent ${sentC0.toString(16).toUpperCase()}, board has ${c0.toString(16).toUpperCase()}`,
      );
    }
    if (after.gateTicks !== cfg.gateTicks) {
      problems.push(`gate sent ${String(cfg.gateTicks)}, board has ${String(after.gateTicks)}`);
    }
    for (const ch of cfg.activeChannels) {
      const want = cfg.thresholdsMv[String(ch) as (typeof KEYS)[number]];
      if (after.thresholds[ch] !== want) {
        problems.push(
          `threshold ch${String(ch)} sent ${String(want)} mV, board has ${String(after.thresholds[ch])} mV`,
        );
      }
    }
    if (problems.length > 0) {
      throw new ConfigMismatch(
        `read-back disagrees with the configuration sent: ${problems.join("; ")}`,
      );
    }
  }

  /**
   * Ends the active session. Graceful ends run the end queries first (bounded by `queriesMaxMs`).
   * `lastDataAt` marks a disconnect: the minutes touching the silence are never emitted.
   */
  private async endSession(
    reason: string,
    graceful: boolean,
    queriesMaxMs: number,
    lostAfter?: number,
  ): Promise<void> {
    const s = this.session;
    if (s === null) return;
    if (graceful && this.source !== null && !s.closing) await this.endQueries(queriesMaxMs);
    s.closing = true;
    this.cancelRetry();
    const at = this.now();
    try {
      for (const t of this.assembler.flush())
        this.storeTrigger(s, t, this.openHost ?? this.lastHostTs);
      this.storeOrphans(s, this.lastHostTs);
    } catch (error) {
      this.reporter.report(
        "error",
        "quarknet-store-failed",
        `could not store the last trigger: ${errorText(error)}`,
      );
    }
    this.openHost = null;
    if (s.counting) {
      if (lostAfter !== undefined && lostAfter > 0 && at > lostAfter)
        s.builder.gap(this.tl(lostAfter), this.tl(at));
      // Never past the last line the board sent: what a silent board did not say is not zero.
      // The alarm belongs to this session: what comes next (calibration, idle) has its own state.
      if (this.reporter.has("quarknet-no-coincidences")) {
        this.reporter.clear("quarknet-no-coincidences");
      }
      const heardUntil = this.tl(Math.min(at, Math.max(this.lastHostTs, s.countingSince)));
      const confirmed = s.stall.confirmedUntil ?? heardUntil;
      const stalled = heardUntil - confirmed > (s.stall.limitMs ?? Number.POSITIVE_INFINITY);
      if (stalled) s.builder.gap(confirmed, heardUntil);
      this.storeMinutes(s.builder.close(stalled ? heardUntil : Math.min(heardUntil, confirmed)), s);
    }
    this.noteLate();
    this.discardedBase += s.builder.discarded;
    this.gapBase += s.builder.gapMinutes;
    this.lateBase += s.builder.late;
    this.lateMinutesBase.push(...s.builder.lateMinutes);
    this.store.endSession(s.id, at, reason);
    this.session = null;
    if (this.phase === "running") this.phase = "idle";
    this.reporter.report("info", "quarknet-session-ended", `session ${s.id} ended: ${reason}`);
    this.emit({ kind: "session-end", sessionId: s.id, reason, at });
  }

  private async endQueries(maxMs: number): Promise<void> {
    if (maxMs <= 0) return;
    let expired = false;
    const run = (async (): Promise<void> => {
      for (const q of this.queries) {
        if (expired) return;
        try {
          await this.controller.send(q, "agent");
        } catch {
          // reported by the controller's onError; the end queries are best effort
        }
      }
    })();
    let timer: NodeJS.Timeout | null = null;
    const limit = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), maxMs);
    });
    const outcome = await Promise.race([run.then(() => "done" as const), limit]);
    if (timer !== null) clearTimeout(timer);
    if (outcome === "timeout") {
      expired = true;
      this.controller.abortAll("end queries timed out");
      this.reporter.report(
        "warn",
        "quarknet-end-queries-timeout",
        "end-of-session queries did not finish in time",
      );
    }
  }

  // ── minutes ────────────────────────────────────────────────────────────────────────────────

  private advanceMinutes(): void {
    const pending = this.pendingStatus;
    if (pending !== null && this.now() - pending.at > PAIR_WINDOW_MS) this.dropPendingStatus();
    const s = this.session;
    if (s === null || s.closing || !s.counting) return;
    try {
      // Never past the last line the board sent: the periodic ST is its sign of life, so a silent
      // board does not turn into zero-count minutes (a later `gap` could not take them back).
      const upTo = Math.min(this.now() - MINUTE_LAG_MS, Math.max(this.lastHostTs, s.countingSince));
      const confirmed = s.stall.confirmedUntil;
      // Once the rate is known, a minute counts only when a coincidence after its end proves that
      // the acquisition was still working (with a stall, `noteStall` then takes the minute out).
      this.storeMinutes(
        s.builder.advance(Math.min(this.tl(upTo), confirmed ?? Number.POSITIVE_INFINITY)),
        s,
      );
      this.noteLate();
      const limit = s.stall.limitMs;
      // Measured to the last line heard, not to the clock: lines still queued in a busy computer
      // are not a silence, and a board that says nothing at all is the connection's silence.
      const quietMs = confirmed === null ? 0 : this.tl(this.lastHostTs) - confirmed;
      if (limit !== null && quietMs > limit && !this.reporter.has("quarknet-no-coincidences")) {
        this.reporter.raise(
          "quarknet-no-coincidences",
          `no coincidence for ${String(Math.round(quietMs / 1000))} s; no minute is recorded until they ` +
            "come back (check the high voltage, the cables and the power of the board)",
        );
      }
    } catch (error) {
      this.throttled("minute-failed", () =>
        this.reporter.report(
          "error",
          "quarknet-minute-failed",
          `could not store minutes: ${errorText(error)}`,
        ),
      );
    }
  }

  /** Items that arrived for a minute already decided: counted, and a condition says which minutes. */
  private noteLate(): void {
    const late = this.lateBase + (this.session?.builder.late ?? 0);
    if (late <= this.lateSeen) return;
    this.lateSeen = late;
    const minutes = [...this.lateMinutesBase, ...(this.session?.builder.lateMinutes ?? [])];
    this.reporter.raise(
      "quarknet-late-items",
      `${String(late)} items arrived after their minute was decided; those minutes (${minutes
        .slice(-5)
        .map((m) => new Date(m).toISOString())
        .join(", ")}) are stored short or skipped, never rewritten`,
      { late, minutes: minutes.slice(-20) },
    );
  }

  private storeMinutes(minutes: QnMinute[], s: ActiveSession): void {
    for (const m of minutes) {
      if (this.store.insertMinute(m) === "stored") {
        s.minutesStored += 1;
        this.lastMinute = m;
        this.emit({ kind: "minute", minute: m });
      } else {
        // The database already holds this minute (an earlier session covered it): the stored one wins.
        this.duplicates += 1;
        this.reporter.report(
          "warn",
          "quarknet-duplicate-minute",
          `minute ${new Date(m.ts).toISOString()} was already stored; the new value was not written`,
          { ts: m.ts, coincidences: m.coincidences },
        );
      }
    }
  }

  private emit(e: QnAgentEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (error) {
        this.reporter.report(
          "warn",
          "quarknet-listener-failed",
          `an event listener failed: ${errorText(error)}`,
        );
      }
    }
  }
}

function newId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 24);
}
