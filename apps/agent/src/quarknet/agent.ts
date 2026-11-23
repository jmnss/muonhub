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
import type { Reporter } from "../reporter.js";
import type { AgentLineSource, SourceFactory } from "../sources/types.js";
import { SourceSupervisor, type SourceState } from "../sources/supervisor.js";
import { deviceLabel, type AgentStatus } from "../status.js";
import { RAW_FLAG_MANUAL, RAW_FLAG_OUTGOING } from "../store/types.js";
import type { LocalStore, RawLineRow } from "../store/types.js";
import { TriggerAssembler, type AssembledTrigger } from "./assembler.js";
import { CpldClock } from "./clock.js";
import {
  classifyCommand,
  formatGateCommands,
  formatTlCommand,
  formatWcCommand,
  validateConsoleLine,
} from "./commands.js";
import { QuarkNetController, type CommandOrigin } from "./controller.js";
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

export type QnPhase = "idle" | "starting" | "running" | "error";

export interface QnError {
  at: number;
  code: "quarknet-start-failed" | "quarknet-config-mismatch";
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
  | { kind: "error"; error: QnError };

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
  clock: { hz: number | null };
  gps: { valid: boolean | null; satellites: number | null };
  /** Why triggers have no GPS time (null while the last trigger was timed). */
  timing: { timedTriggers: number; untimedTriggers: number; reason: string | null };
  lastMinute: QnMinute | null;
  lastScalers: QnScalerReading | null;
  lastError: QnError | null;
  /** Triggers stored by this run. */
  triggers: number;
  orphanLines: number;
  discardedMinutes: number;
  /** Minutes not emitted because they touched a disconnect. */
  gapMinutes: number;
  /** Items that arrived for a minute already decided (never silently lost). */
  lateItems: number;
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
  stSentAt: number;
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
  private pendingStatus: { at: number; r: Extract<QnResponse, { type: "status" }> } | null = null;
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
  private readonly throttle = new Map<string, number>();
  private readonly listeners = new Set<(e: QnAgentEvent) => void>();
  private readonly rawListeners = new Set<(line: FramedLine) => void>();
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

  start(): Promise<void> {
    this.closeStaleSessions();
    this.advanceTimer = setInterval(() => this.advanceMinutes(), ADVANCE_EVERY_MS);
    this.advanceTimer.unref();
    this.supervisor.start();
    return Promise.resolve();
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
    });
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
      clock: { hz: s?.clock.hz ?? null },
      gps: { valid: this.gpsValid, satellites: this.satellites },
      timing: {
        timedTriggers: this.timed,
        untimedTriggers: this.untimed,
        reason: this.untimedReason,
      },
      lastMinute: this.lastMinute,
      lastScalers: this.lastScalers,
      lastError: this.lastError,
      triggers: this.triggers,
      orphanLines: this.assembler.orphanLines,
      discardedMinutes: this.discardedBase + (builder?.discarded ?? 0),
      gapMinutes: this.gapBase + (builder?.gapMinutes ?? 0),
      lateItems: this.lateBase + (builder?.late ?? 0),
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
      restarts: 0,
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
      session: null,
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
      clock: { synchronized: false, source: "not probed", offsetMs: 0, holding: false },
      disk: { freeBytes: null, level: "ok" },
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
    this.appendRaw(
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
      this.lastHostTs = line.hostTs;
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
    this.appendRaw([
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
    if (origin === "manual") {
      this.reporter.report("info", "quarknet-console", `console command: ${text}`);
    }
  }

  private appendRaw(rows: RawLineRow[]): void {
    try {
      this.localStore.appendRawLines(rows);
    } catch (error) {
      this.throttled("raw-store-failed", () =>
        this.reporter.report("error", "raw-store-failed", "could not store raw lines", {
          error: errorText(error),
          lines: rows.length,
        }),
      );
    }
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
      if (s !== null && !s.closing && this.phase === "running") this.onBoardReset();
      return;
    }
    if (s === null || s.closing) return; // between sessions: kept in the raw layer only
    const host = this.lastHostTs;
    this.gpsValid = w.gpsValid;
    this.satellites = w.satellites;
    s.clock.observe(w.pps, host);
    const starts = ((w.edges[0] as number) & 0x80) !== 0;
    for (const t of this.assembler.push(w, s.clock.tickNs))
      this.storeTrigger(s, t, this.openHost ?? host);
    if (starts) this.openHost = host;
    this.storeOrphans(s, host);
  }

  private storeOrphans(s: ActiveSession, host: number): void {
    const orphans = this.assembler.takeOrphans();
    if (orphans.length === 0) return;
    this.store.insertOrphan(s.id, host, orphans);
    for (let i = 0; i < orphans.length; i++) s.builder.addOrphan(host);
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
    s.builder.addTrigger(gpsMs, hostTs);
    this.triggers += 1;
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
      this.pendingStatus = { at: host, r };
      this.session?.builder.addEnv(host, r.pressureMbar, r.temperatureC);
    } else if (r.type === "gps") {
      this.gpsValid = r.valid;
      this.satellites = r.satellites;
    } else if (r.type === "scalers" && r.cpldTime === undefined) {
      const st = this.pendingStatus;
      this.pendingStatus = null;
      if (st !== null && host - st.at <= PAIR_WINDOW_MS) this.onScalerRow(r.s, host);
      else {
        this.throttled("unpaired-scalers", () =>
          this.reporter.report(
            "warn",
            "quarknet-unpaired-scalers",
            "a DS line came without its ST line",
          ),
        );
      }
    }
  }

  private onScalerRow(s5: [number, number, number, number, number], host: number): void {
    const s = this.session;
    if (s === null || s.closing) return;
    // `ST 3` resets the counters after each display; the first row after a start reports the
    // counts since an earlier, unknown reset, so it is a running total (resetBefore false).
    const first = s.lastScalerAt === null;
    const resetBefore = !first && this.stMode === 3;
    const interval: ScalerInterval = {
      startMs: first ? s.stSentAt : (s.lastScalerAt as number),
      endMs: host,
      s: s5,
      source: "ST",
      resetBefore,
    };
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
    const minutes = (interval.endMs - interval.startMs) / 60_000;
    const reading: QnScalerReading = {
      sessionId: s.id,
      interval,
      ratesPerMin: resetBefore ? s5.map((c) => c / minutes) : null,
      sigmaPerMin: resetBefore ? s5.map((c) => Math.sqrt(c) / minutes) : null,
    };
    this.lastScalers = reading;
    this.emit({ kind: "scalers", ...reading });
  }

  private onBoardReset(): void {
    this.reporter.report(
      "warn",
      "quarknet-board-reset",
      "the board was reset (initialising lines)",
    );
    const s = this.session;
    if (s !== null) s.closing = true;
    this.epoch += 1;
    this.controller.abortAll("board reset");
    void this.enqueue(async () => {
      await this.endSession("board reset", false, 0);
      if (this.source !== null && !this.stopping) await this.startSequence("apply");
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
      this.store.endSession(
        s.id,
        this.now(),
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
      builder.advance(at); // marks the start of coverage: the first partial minute is discarded
      this.session = {
        id: session.id,
        purpose: session.purpose,
        startedAt: at,
        config,
        builder,
        clock: new CpldClock(),
        seq: 0,
        lastScalerAt: null,
        stSentAt,
        closing: false,
      };
      this.openHost = null;
      this.pendingStatus = null;
      this.lastPurpose = session.purpose;
      this.lastStatusInterval = config.statusIntervalMin;
      this.emit({ kind: "session-start", session });
      await this.step(epoch, "CE");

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
    if (lostAfter !== undefined && lostAfter > 0 && at > lostAfter) s.builder.gap(lostAfter, at);
    this.storeMinutes(s.builder.close(at));
    this.discardedBase += s.builder.discarded;
    this.gapBase += s.builder.gapMinutes;
    this.lateBase += s.builder.late;
    this.store.endSession(s.id, at, reason);
    this.session = null;
    if (this.phase === "running") this.phase = "idle";
    this.reporter.report("info", "quarknet-session-ended", `session ${s.id} ended: ${reason}`);
    this.emit({ kind: "session-end", sessionId: s.id, reason, at });
  }

  private async endQueries(maxMs: number): Promise<void> {
    if (maxMs <= 0) return;
    const run = (async (): Promise<void> => {
      for (const q of this.queries) {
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
    const s = this.session;
    if (s === null || s.closing) return;
    try {
      this.storeMinutes(s.builder.advance(this.now() - MINUTE_LAG_MS));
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

  private storeMinutes(minutes: QnMinute[]): void {
    for (const m of minutes) {
      if (this.store.insertMinute(m) === "stored") {
        this.lastMinute = m;
        this.emit({ kind: "minute", minute: m });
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
