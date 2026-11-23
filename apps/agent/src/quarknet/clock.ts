/**
 * CPLD clock measured from consecutive distinct 1PPS words (spec 0093 FR2). Verified: the LEOPARD
 * board runs at exactly 25 MHz (tick 40 ns).
 */
export interface CpldClockOptions {
  nominalHz?: number;
  /** Accepted relative deviation from nominal. Default 0.05. */
  tolerance?: number;
}

export const NOMINAL_CPLD_HZ = 25_000_000;
/** Largest host gap (whole seconds) between distinct 1PPS words that still yields a measurement. */
const MAX_GAP_SECONDS = 3;
/** Host delivery jitter tolerated before an out-of-window gap counts as evidence of a bad clock. */
const JITTER_S = 0.25;

export class CpldClock {
  private readonly nominalHz: number;
  private readonly tolerance: number;
  private lastPps: number | null = null;
  private lastHostMs: number | null = null;
  private consistent = 0;
  /** Consistent seconds required before a value is trusted: 1 at start, 2 after a jump. */
  private required = 1;
  private current: number | null = null;

  constructor(options: CpldClockOptions = {}) {
    this.nominalHz = options.nominalHz ?? NOMINAL_CPLD_HZ;
    this.tolerance = options.tolerance ?? 0.05;
  }

  get hz(): number | null {
    return this.current;
  }

  get tickNs(): number | null {
    return this.current === null ? null : 1e9 / this.current;
  }

  /**
   * `pps` is word 10 of an event line; `hostMs` is the host receive time of that line. Only changes
   * are used. The number of seconds k between two distinct 1PPS words is bounded by the host clock,
   * not taken from the counter itself (that would make the tolerance check vacuous). A line arrives
   * some time after its 1PPS tick, so two lines k ticks apart have a host gap g strictly between
   * k - 1 and k + 1: the candidates are the k in that window, and the measurement is the one
   * candidate whose rate delta / k is within tolerance. Gaps are measured up to
   * MAX_GAP_SECONDS + 1 s of host time, so k is at most MAX_GAP_SECONDS + 1.
   *
   * - one candidate within tolerance: a measurement (two consistent seconds after a reset);
   * - none, but the counter's own k (round(delta / nominal)) is within tolerance and only just
   *   outside the window (USB delivery jitter): ambiguous, skipped, the last value is kept;
   * - a gap longer than MAX_GAP_SECONDS + 1 s: no measurement, the last value is kept (the crystal
   *   does not change while no events arrive);
   * - otherwise (a rate outside tolerance, a counter reset): the value is reset to null.
   *
   * Low trigger rates used to reset the value on every ambiguous gap (code review 2026-11-23).
   */
  observe(pps: number, hostMs: number): void {
    if (this.lastPps === null || this.lastHostMs === null) {
      this.lastPps = pps;
      this.lastHostMs = hostMs;
      return;
    }
    if (pps === this.lastPps) return;
    const delta = (pps - this.lastPps) >>> 0;
    const g = (hostMs - this.lastHostMs) / 1000;
    this.lastPps = pps;
    this.lastHostMs = hostMs;
    if (g >= MAX_GAP_SECONDS + 1) return; // too long to count seconds: keep the last value
    const within = (k: number): boolean =>
      Math.abs(delta / k - this.nominalHz) <= this.tolerance * this.nominalHz;
    const fits: number[] = [];
    for (let k = Math.max(1, Math.floor(g - 1) + 1); k < g + 1; k++) {
      if (k > g - 1 && within(k)) fits.push(k);
    }
    if (fits.length === 1) {
      const hz = delta / (fits[0] as number);
      this.consistent += 1;
      if (this.consistent >= this.required) this.current = hz;
      return;
    }
    const k0 = Math.round(delta / this.nominalHz);
    if (
      fits.length === 0 &&
      k0 >= 1 &&
      k0 <= MAX_GAP_SECONDS + 1 &&
      within(k0) &&
      Math.abs(g - k0) < 1 + JITTER_S
    ) {
      return; // ambiguous: neither a measurement nor evidence of a wrong clock
    }
    this.current = null;
    this.consistent = 0;
    this.required = 2;
  }
}

/** Frequency from a series of 1PPS words with their host times, or `null` without a valid measurement. */
export function measureCpldHz(
  samples: readonly { pps: number; hostMs: number }[],
  options?: CpldClockOptions,
): number | null {
  const clock = new CpldClock(options);
  for (const s of samples) clock.observe(s.pps, s.hostMs);
  return clock.hz;
}
