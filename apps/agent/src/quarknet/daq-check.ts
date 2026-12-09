/**
 * Was it the data acquisition or the sky? (spec 0093 FR3, ADR-006). A minute is never rejected for
 * having few counts: that would erase exactly the decreases one wants to measure. Only evidence that
 * the acquisition failed counts, and there are two independent kinds:
 *
 *  1. A pause no real decrease could make. Coincidences are a Poisson process, so a pause of k mean
 *     intervals has probability e^-k. The limit is 30 mean intervals (at least 5 s): 1e-13 per
 *     interval, and still 3e-7 if the flux halved, far beyond any known decrease. A decrease makes
 *     events rarer; it does not stop them. Above 360 per minute the 5 s floor governs (50 or more
 *     mean intervals, e^-50 = 2e-22). Without GPS the times are when the computer received the
 *     lines; the floor also absorbs their delivery jitter.
 *  2. The board's own counter. S4 counts coincidences in hardware, before the serial line and the
 *     computer. If S4 and the events received agree, nothing was lost on the way and a low rate is
 *     what the detector saw. If S4 is larger, the difference is lost events.
 *
 * Neither can tell a decrease of the flux from a detector that became less efficient (high voltage,
 * light leak): that is what the singles rates are for.
 */
const MIN_INTERVALS = 100;
const STALL_MIN_MS = 5000;
const STALL_MEANS = 30;

/** Kind 1. Feed it the time of every trigger of one session. */
export class StallDetector {
  private last: number | null = null;
  private clock: "gps" | "host" = "host";
  private n = 0;
  private sum = 0;

  /** A pause longer than this is a stall; null until enough triggers were seen to know the rate. */
  get limitMs(): number | null {
    if (this.n < MIN_INTERVALS) return null;
    return Math.max(STALL_MIN_MS, (STALL_MEANS * this.sum) / this.n);
  }

  get meanMs(): number | null {
    return this.n < MIN_INTERVALS ? null : this.sum / this.n;
  }

  /** The acquisition is known to have worked until here; null while the rate is unknown. */
  get confirmedUntil(): number | null {
    return this.limitMs === null ? null : this.last;
  }

  /**
   * Returns when the stall that this trigger ends began, or null when there was none. `clock`: what
   * timed the trigger; across a change (GPS found or lost) two times cannot be compared, so the
   * first one after it only starts again.
   */
  observe(at: number, clock: "gps" | "host" = "host"): number | null {
    const last = this.last;
    if (last === null || clock !== this.clock) {
      this.last = at;
      this.clock = clock;
      return null;
    }
    const pause = at - last;
    // The computer's clock can step back a little: not a pause, and not a reason to go back.
    if (pause < 0) return null;
    this.last = at;
    const limit = this.limitMs;
    if (limit !== null && pause > limit) return last;
    this.n += 1;
    this.sum += pause;
    return null;
  }
}

export type DaqCheck = "ok" | "lost" | "unknown";

/**
 * Events that may cross the moment the board resets its counters, and a small relative allowance.
 * Dead time cannot explain a difference (it removes events from S4 and the stream alike), so the
 * allowance is kept small: 1 % would hide losses as large as a pressure effect (0.1-0.2 %/hPa).
 */
const BOUNDARY_EVENTS = 5;
const TOLERANCE = 0.002;

/** Kind 2: the hardware coincidence counter against the events received in the same interval. */
export function checkScalers(s4: number, received: number | null): DaqCheck {
  if (received === null) return "unknown";
  return Math.abs(s4 - received) <= Math.max(BOUNDARY_EVENTS, TOLERANCE * s4) ? "ok" : "lost";
}

const MINUTE_MS = 60_000;
const EDGE_SLACK_MS = 2000;

/** The check of a UTC minute from the scaler intervals that touch it. */
export function checkMinute(
  ts: number,
  intervals: ReadonlyArray<{
    startMs: number;
    endMs: number;
    s4: number;
    received: number | null;
  }>,
): DaqCheck {
  const end = ts + MINUTE_MS;
  const touching = intervals.filter((i) => i.startMs < end && i.endMs > ts);
  if (touching.length === 0) return "unknown";
  const checks = touching.map((i) => checkScalers(i.s4, i.received));
  if (checks.includes("lost")) return "lost";
  const covered =
    Math.min(...touching.map((i) => i.startMs)) <= ts + EDGE_SLACK_MS &&
    Math.max(...touching.map((i) => i.endMs)) >= end - EDGE_SLACK_MS;
  return covered && !checks.includes("unknown") ? "ok" : "unknown";
}
