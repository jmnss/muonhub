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

export class CpldClock {
  private readonly nominalHz: number;
  private readonly tolerance: number;
  private lastPps: number | null = null;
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
   * `pps` is word 10 of an event line. Only changes are used; a change means one or more whole
   * seconds elapsed (events can be sparse), so the second count is inferred from the nominal rate.
   * The host time is not needed for the measurement.
   */
  observe(pps: number, _hostMs: number): void {
    if (this.lastPps === null) {
      this.lastPps = pps;
      return;
    }
    if (pps === this.lastPps) return;
    const delta = (pps - this.lastPps) >>> 0;
    this.lastPps = pps;
    const seconds = Math.max(1, Math.round(delta / this.nominalHz));
    const hz = delta / seconds;
    if (Math.abs(hz - this.nominalHz) > this.tolerance * this.nominalHz) {
      this.current = null;
      this.consistent = 0;
      this.required = 2;
      return;
    }
    this.consistent += 1;
    if (this.consistent >= this.required) this.current = hz;
  }
}

/** Frequency from a series of 1PPS words, or `null` without a valid measurement. */
export function measureCpldHz(ppsWords: readonly number[], options?: CpldClockOptions): number | null {
  const clock = new CpldClock(options);
  for (const w of ppsWords) clock.observe(w, 0);
  return clock.hz;
}
