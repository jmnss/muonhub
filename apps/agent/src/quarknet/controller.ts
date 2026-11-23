/**
 * QuarkNet command controller (spec 0093 FR1). Serialises commands onto the serial write path and
 * matches the board's replies to them, without ever swallowing an event line.
 *
 * Real board grammar (docs/science/SERIAL-FORMATS.md section 6): commands end with CR only; the
 * board echoes each command, then replies. Single-line replies resolve on arrival; multi-line
 * replies (DG, V1-V3, help pages, BA) have no terminator, so a `ResponseCollector` ends them at the
 * next echo, event or response, or after `REPLY_IDLE_MS` of silence (the idle timer is owned here).
 *
 * Data flow. The owner feeds every received line, as text, to `feed(text)`; the controller
 * classifies it against the head-of-queue command and calls `onLine`. Lines then go one of two
 * ways:
 *  - consumed: the echo of the head command and the reply that answers it (they resolve `send`);
 *  - passed through, untouched, to `onUnsolicited(line)`: every event line (even while a command
 *    is pending), the periodic ST and unlabelled DS pair, any response the head command does not
 *    expect, derived replies (the `gps` response parsed from a DG reply) and malformed lines.
 *    With no command pending, every line is unsolicited, including stray echoes.
 *
 * Failures (`QuarkNetTimeoutError`, `QuarkNetCommandError`, a failed write) reject the `send`
 * promise and are also reported through `onError(error, command)`, so none is ever silent. A timed
 * out command is abandoned and the queue moves on; a late reply to it is delivered as unsolicited.
 */
import { COMMAND_EOL, validateConsoleLine } from "./commands.js";
import { REPLY_IDLE_MS, ResponseCollector, classifyLine } from "./responses.js";
import type { QnLine, QnResponse } from "./responses.js";

export const COMMAND_SETTLE_MS = 300;
export const DEFAULT_COMMAND_TIMEOUT_MS = 3000;

export type CommandOrigin = "agent" | "manual";

export class QuarkNetTimeoutError extends Error {
  constructor(
    readonly command: string,
    readonly timeoutMs: number,
  ) {
    super(`no reply to "${command}" within ${String(timeoutMs)} ms`);
    this.name = "QuarkNetTimeoutError";
  }
}

export class QuarkNetCommandError extends Error {
  constructor(
    readonly command: string,
    readonly reply: string,
  ) {
    super(`board rejected "${command}": ${reply}`);
    this.name = "QuarkNetCommandError";
  }
}

export interface QuarkNetControllerOptions {
  /** Writes raw text to the port (already terminated). Errors propagate. */
  write: (text: string) => Promise<void>;
  /**
   * Called once per command, just before it is written. `text` is the command without EOL. When it
   * throws (the record of the command could not be stored) the command is NOT written: its `send`
   * rejects with that error and the queue moves on.
   */
  onOutgoing: (text: string, origin: CommandOrigin) => void;
  /**
   * The write of a command already announced through `onOutgoing` failed: it never reached the
   * board. Called in addition to `onError` and the rejected `send`.
   */
  onWriteFailed?: (text: string, origin: CommandOrigin, error: Error) => void;
  /** Lines not consumed as the head command's echo or reply (see the module comment). */
  onUnsolicited: (line: QnLine) => void;
  /** Every failure, in addition to the rejected promise. */
  onError: (error: Error, command: string) => void;
  /** Optional tap on every classified line, before routing. */
  onLine?: (line: QnLine) => void;
  now: () => number;
  /** Default 3000 ms. */
  timeoutMs?: number;
}

type Expect = "none" | QnResponse["type"];

const NO_REPLY = new Set(["CE", "CD", "WC", "WT", "RB", "SA"]);
const EXPECT_BY_WORD: Record<string, Expect> = {
  DS: "scalers",
  ST: "status",
  TH: "thermometer",
  TL: "thresholds",
  DC: "control",
  DT: "tmc",
  TI: "time",
  BA: "barometer",
  DG: "text",
  V1: "text",
  V2: "text",
  V3: "text",
  H1: "text",
  HE: "text",
  HB: "text",
  HS: "text",
  HT: "text",
};

/** What reply a command produces. Unknown commands expect none (a `Syntax Err?` still rejects). */
export function expectedReply(command: string): Expect {
  const tokens = command.trim().toUpperCase().split(/\s+/);
  const word = tokens[0] ?? "";
  if (NO_REPLY.has(word)) return "none";
  if ((word === "TL" || word === "ST") && tokens.length > 1) return "none";
  if (word === "BA" && tokens.length > 1) return "none";
  return EXPECT_BY_WORD[word] ?? "none";
}

interface Pending {
  readonly command: string;
  readonly origin: CommandOrigin;
  readonly expect: Expect;
  readonly resolve: (r: QnResponse | null) => void;
  readonly reject: (e: Error) => void;
  echoSeen: boolean;
  settled: boolean;
}

export class QuarkNetController {
  private readonly o: QuarkNetControllerOptions;
  private readonly timeoutMs: number;
  private readonly queue: Pending[] = [];
  private head: Pending | null = null;
  private readonly collector = new ResponseCollector();
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: QuarkNetControllerOptions) {
    this.o = o;
    this.timeoutMs = o.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  get busy(): boolean {
    return this.head !== null || this.queue.length > 0;
  }

  send(command: string, origin: CommandOrigin = "agent"): Promise<QnResponse | null> {
    const checked = validateConsoleLine(command);
    if (!checked.ok) {
      const error = new QuarkNetCommandError(command, checked.reason);
      this.report(error, command);
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({
        command: checked.line,
        origin,
        expect: expectedReply(checked.line),
        resolve,
        reject,
        echoSeen: false,
        settled: false,
      });
      this.pump();
    });
  }

  /** Rejects the pending and queued commands (for example when the port closes). */
  abortAll(reason: string): void {
    const error = new Error(reason);
    const all = [...(this.head ? [this.head] : []), ...this.queue.splice(0)];
    this.clearTimers();
    this.head = null;
    this.collector.flushIdle();
    for (const p of all) this.fail(p, error);
  }

  /** Classifies a received line against the head command and routes it. */
  feed(text: string): void {
    this.onLine(classifyLine(text, this.head?.command ?? null));
  }

  onLine(line: QnLine): void {
    this.o.onLine?.(line);
    const head = this.head;
    if (head === null) {
      this.o.onUnsolicited(line);
      return;
    }
    if (line.kind === "echo") {
      head.echoSeen = true;
      if (head.expect === "none" && this.settleTimer === null) {
        this.settleTimer = setTimeout(() => {
          this.settleTimer = null;
          this.complete(head, null);
        }, COMMAND_SETTLE_MS);
      }
    } else {
      this.route(line);
    }
    // The collector sees every line, events included, so an event ends an open reply.
    const outputs = this.collector.feed(line);
    this.claim(head, outputs);
    if (!head.settled && this.collector.active) {
      this.clearIdle();
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        this.claim(head, this.collector.flushIdle());
        // A multi-line command with an empty reply still ends here.
        if (!head.settled && head.expect === "text") this.complete(head, null);
      }, REPLY_IDLE_MS);
    }
  }

  private route(line: QnLine): void {
    // Responses are not routed here: they come out of the collector (see `claim`), so a reply is
    // never delivered twice.
    if (line.kind === "malformed" && this.collector.active) return; // body of an open reply
    if (line.kind !== "response") this.o.onUnsolicited(line);
  }

  private claim(head: Pending, outputs: QnResponse[]): void {
    for (const r of outputs) {
      if (!head.settled && r.type === "error") {
        this.fail(head, new QuarkNetCommandError(head.command, r.text), true);
      } else if (!head.settled && this.claims(head, r)) {
        this.complete(head, r);
      } else {
        this.o.onUnsolicited({ kind: "response", response: r });
      }
    }
  }

  /** Whether `r` is the reply the head command is waiting for. */
  private claims(head: Pending, r: QnResponse): boolean {
    if (!head.echoSeen || r.type !== head.expect) return false;
    if (r.type === "scalers") return r.cpldTime !== undefined; // unlabelled DS is the periodic one
    if (r.type === "text") return r.command === head.command.trim().split(/\s+/)[0]?.toUpperCase();
    return true;
  }

  private pump(): void {
    if (this.head !== null) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.head = next;
    try {
      this.o.onOutgoing(next.command, next.origin);
    } catch (e) {
      this.fail(next, e instanceof Error ? e : new Error(String(e)), true);
      return;
    }
    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = null;
      this.fail(next, new QuarkNetTimeoutError(next.command, this.timeoutMs), true);
    }, this.timeoutMs);
    this.o.write(`${next.command}${COMMAND_EOL}`).catch((e: unknown) => {
      const error = e instanceof Error ? e : new Error(String(e));
      try {
        this.o.onWriteFailed?.(next.command, next.origin, error);
      } catch {
        // A failing sink must not break the command queue.
      }
      this.fail(next, error, true);
    });
  }

  private complete(p: Pending, value: QnResponse | null): void {
    if (p.settled) return;
    p.settled = true;
    this.finish(p);
    p.resolve(value);
  }

  private fail(p: Pending, error: Error, advance = false): void {
    if (p.settled) return;
    p.settled = true;
    if (advance) this.finish(p);
    this.report(error, p.command);
    p.reject(error);
  }

  private finish(p: Pending): void {
    if (this.head !== p) return;
    this.clearTimers();
    this.collector.flushIdle();
    this.head = null;
    this.pump();
  }

  private report(error: Error, command: string): void {
    try {
      this.o.onError(error, command);
    } catch {
      // A failing error sink must not break the command queue.
    }
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.clearIdle();
    for (const t of [this.timeoutTimer, this.settleTimer]) if (t !== null) clearTimeout(t);
    this.timeoutTimer = null;
    this.settleTimer = null;
  }
}
