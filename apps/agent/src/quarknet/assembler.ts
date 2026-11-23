/** Assembly of multi-line triggers (spec 0093 FR2). */
import { DECODER_VERSION, EDGE_NEW_TRIGGER, EDGE_TMC_MASK, EDGE_VALID, TMC_BINS } from "./words.js";
import type { EventWords } from "./words.js";

export { DECODER_VERSION };

/**
 * Edge times are undefined for one of two reasons: the CPLD clock is not yet known (the raw words
 * are kept in `AssembledTrigger.words`), or the channel has no valid edge of that kind.
 */
export interface ChannelEdge {
  channel: 0 | 1 | 2 | 3;
  reNs?: number;
  feNs?: number;
  totNs?: number;
}

export interface AssembledTrigger {
  trigger: number;
  lines: number;
  /** Channels with a valid rising edge, in channel order. */
  channels: ChannelEdge[];
  multiplicity: number;
  words: EventWords[];
  /** Trigger count `00000000`: the board is still initialising. */
  initialising: boolean;
  /** Closed early because a line of the stream failed to decode (`markMalformed`). */
  truncated: boolean;
}

const CHANNELS = [0, 1, 2, 3] as const;

function build(words: EventWords[], tickNs: number | null, truncated = false): AssembledTrigger {
  const first = words[0] as EventWords;
  const channels: ChannelEdge[] = [];
  for (const channel of CHANNELS) {
    let re: number | undefined;
    let fe: number | undefined;
    // Edge times in ticks (fractional); ns only when the tick length is known.
    for (const w of words) {
      const dt = (w.trigger - first.trigger) >>> 0;
      const reByte = w.edges[channel * 2] as number;
      const feByte = w.edges[channel * 2 + 1] as number;
      const toTicks = (b: number): number => dt + (b & EDGE_TMC_MASK) / TMC_BINS;
      if (re === undefined && reByte & EDGE_VALID) re = toTicks(reByte);
      if (re !== undefined && feByte & EDGE_VALID) {
        const f = toTicks(feByte);
        if (fe === undefined && f >= re) fe = f;
      }
    }
    if (re === undefined) continue;
    const edge: ChannelEdge = { channel };
    if (tickNs !== null) {
      edge.reNs = re * tickNs;
      if (fe !== undefined) {
        edge.feNs = fe * tickNs;
        edge.totNs = (fe - re) * tickNs;
      }
    }
    channels.push(edge);
  }
  return {
    trigger: first.trigger,
    lines: words.length,
    channels,
    multiplicity: channels.length,
    words,
    initialising: first.trigger === 0,
    truncated,
  };
}

const DEFAULT_SPAN_TICKS = 64;
/** CPLD tick (25 MHz) in ns, nominal: the window only needs to be generous, not exact. */
const NOMINAL_TICK_NS = 40;

/**
 * Continuation window, in CPLD ticks, for a gate of `gateTicks` register counts (10 ns each): the
 * whole gate plus a margin, and never less than the default 64 ticks (2.56 us). A fixed 64 ticks
 * split triggers into orphans for gates wider than about 2.5 us (code review 2026-11-23).
 */
export function spanTicksForGate(gateTicks: number): number {
  return Math.max(DEFAULT_SPAN_TICKS, Math.ceil((gateTicks * 10) / NOMINAL_TICK_NS) + 16);
}

export interface TriggerAssemblerOptions {
  /** Largest (line.trigger - first.trigger) mod 2^32 of a continuation line. Default 64 ticks. */
  maxSpanTicks?: number;
}

export class TriggerAssembler {
  private current: EventWords[] = [];
  private currentTickNs: number | null = null;
  private orphans: EventWords[] = [];
  private maxSpanTicks: number;
  /** Continuation lines that belong to no open trigger (never silently dropped; see takeOrphans). */
  orphanLines = 0;

  constructor(options: TriggerAssemblerOptions = {}) {
    this.maxSpanTicks = options.maxSpanTicks ?? DEFAULT_SPAN_TICKS;
  }

  /** Sets the continuation window for the next lines (at a session start, from its gate). */
  setMaxSpanTicks(ticks: number): void {
    this.maxSpanTicks = ticks;
  }

  /** Returns the triggers completed by this line (the previous one when a new trigger starts). */
  push(w: EventWords, tickNs: number | null): AssembledTrigger[] {
    const starts = ((w.edges[0] as number) & EDGE_NEW_TRIGGER) !== 0;
    const done: AssembledTrigger[] = [];
    if (starts) {
      if (this.current.length > 0) done.push(build(this.current, this.currentTickNs));
      this.current = [w];
      this.currentTickNs = tickNs;
    } else if (
      this.current.length > 0 &&
      (w.trigger - (this.current[0] as EventWords).trigger) >>> 0 <= this.maxSpanTicks
    ) {
      this.current.push(w);
      // A tick length measured while the trigger was open is the better one.
      if (tickNs !== null) this.currentTickNs = tickNs;
    } else {
      this.orphanLines += 1;
      this.orphans.push(w);
    }
    return done;
  }

  /**
   * The caller reports a line of the stream that failed to decode: the open trigger can no longer
   * be trusted to be complete, so it is closed (flagged `truncated`) and later continuations
   * become orphans instead of merging into it.
   */
  markMalformed(): AssembledTrigger[] {
    if (this.current.length === 0) return [];
    const t = build(this.current, this.currentTickNs, true);
    this.current = [];
    return [t];
  }

  /** Orphan lines collected since the last call. */
  takeOrphans(): EventWords[] {
    const o = this.orphans;
    this.orphans = [];
    return o;
  }

  flush(): AssembledTrigger[] {
    if (this.current.length === 0) return [];
    const t = build(this.current, this.currentTickNs);
    this.current = [];
    return [t];
  }
}
