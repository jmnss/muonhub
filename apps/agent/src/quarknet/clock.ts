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
   * are used. The elapsed whole seconds come from the host clock (not from the counter itself, which
   * would make the tolerance check vacuous): 1..MAX_GAP_SECONDS host seconds are measurable; a
   * counter reset, a gap that is too long or a rate outside tolerance resets the measurement and
   * requires two consistent seconds afterwards.
   */
  observe(pps: number, hostMs: number): void {
    if (this.lastPps === null || this.lastHostMs === null) {
      this.lastPps = pps;
      this.lastHostMs = hostMs;
      return;
    }
    if (pps === this.lastPps) return;
    const delta = (pps - this.lastPps) >>> 0;
    const hostSeconds = Math.round((hostMs - this.lastHostMs) / 1000);
    this.lastPps = pps;
    this.lastHostMs = hostMs;
    const hz = hostSeconds >= 1 && hostSeconds <= MAX_GAP_SECONDS ? delta / hostSeconds : NaN;
    if (!(Math.abs(hz - this.nominalHz) <= this.tolerance * this.nominalHz)) {
      this.current = null;
      this.consistent = 0;
      this.required = 2;
      return;
    }
    this.consistent += 1;
    if (this.consistent >= this.required) this.current = hz;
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
