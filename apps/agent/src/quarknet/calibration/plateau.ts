/**
 * Plateau detection (spec 0093 FR4). Pure and deterministic: the same points always give the same
 * answer, whatever their order.
 *
 * ## The rule (explainable in one sentence)
 * Sort the points by x. The plateau starts at the first point that begins a run of at least
 * three consecutive points in which each new point lies within 2 sigma of the running mean of the
 * run before it (sigma = the point's sqrt(N)/T and the mean's own uncertainty added in
 * quadrature, but never less than 2 % of the mean).
 *
 * Why 2 sigma and a 2 % floor, not the 1 sigma first sketched in the plan: a true flat curve
 * leaves a 1 sigma band 32 % of the time, so three points in a row pass only about half the time
 * and the suggestion jumps around between runs; and with tens of thousands of counts a pure
 * sigma test rejects any real slope (a plateau is never flatter than a couple of percent).
 * The suggested operating point is that first point of the run: the manual advises
 * setting the voltage "not far after the plateau begins". A run needs a positive mean and at
 * least 10 counts in total, so an empty or starved curve is never a plateau. A rate is never
 * given a sigma below one count per point (an N = 0 point is not "exact").
 *
 * A run is not a plateau when any point measured after it lies above the run's mean by more than
 * 3 sigma (that point's and the mean's, in quadrature) and more than 5 % of the mean: the rate
 * is still rising, so the flat stretch was a fluctuation on the slope (seen on the lab board,
 * 2026-11-23). Nor is a run whose weighted straight-line fit has a slope above 2 sigma that
 * changes the rate by more than 2 % across the run: the running-mean band alone lets a steady
 * climb of about 1.5 % per point through. A plateau is `confirmed` when a point measured above
 * it shows that the rate stays flat, or when it spans at least 0.1 V (the manual's step); a
 * shorter run that reaches the highest measured point could still be a stretch of the slope.
 *
 * ## Noise region
 * Beyond the plateau start, the first point whose singles rate has risen by more than 20 %
 * (relative to the start point) faster than the coincidence rate, and by more than 3 sigma of
 * that difference, marks the noise region (`noiseFromX`): singles keep rising from tube or
 * electronics noise while real coincidences do not.
 */

/** One measurement point of a threshold scan (x in mV) or a high-voltage plateau (x in V). */
export interface PlateauPoint {
  x: number;
  /** Measured interval in seconds: the board's time when available (see `interval.source`). */
  seconds: number;
  /** The interval that was asked for. */
  requestedSeconds: number;
  /** Counts S0..S3 since the reset. */
  singles: number[];
  /** Coincidence (trigger) count S4. */
  coincidences: number;
  /** Coincidence rate per minute and its sqrt(N)/T. */
  ratePerMin: number;
  sigmaPerMin: number;
  singlesPerMin: number[];
  singlesSigmaPerMin: number[];
  /** Expected accidental coincidences per minute, 2 tau sum(R_i R_j); never subtracted. */
  accidentalPerMin?: number;
  interval: {
    hostSeconds: number;
    /** Board CPLD time difference at 25 MHz; absent when it was not valid or not usable. */
    cpldSeconds?: number;
    /** Host time from just before `RB` to the first `DS` reply, added to `cpldSeconds`. */
    leadSeconds?: number;
    /**
     * Which clock `seconds` comes from. `cpld`: `cpldSeconds + leadSeconds`; `host`: `hostSeconds`
     * (no usable S5, or a point longer than the counter's wrap). Absent in points saved before
     * 2026-11-24, which used host time.
     */
    source?: "cpld" | "host";
    method: string;
  };
  warnings: string[];
}

export type PlateauMetric =
  | {
      metric: "coincidences";
      /** Channel under test: enables the noise-region check. */ channel?: 0 | 1 | 2 | 3;
    }
  | { metric: "singles"; channel: 0 | 1 | 2 | 3 };

export interface OperatingPoint {
  x: number;
  /** One sentence for the screen. */
  reason: string;
  plateauFromX: number;
  plateauToX: number;
  pointsInPlateau: number;
  /** First x past the plateau start where singles rise faster than coincidences; null if none. */
  noiseFromX: number | null;
  /** Half of the spacing to the next point (the resolution of the choice). */
  uncertainty: number;
  /**
   * False when the plateau is narrower than 0.1 V and reaches the highest measured point, so
   * nothing shows that the rate stays flat above it.
   */
  confirmed: boolean;
}

const MIN_RUN = 3;
const MIN_COUNTS = 10;
/** Smallest tolerance around the running mean, as a fraction of it (see the rule above). */
const MIN_TOLERANCE = 0.02;
/** Width of the band, in sigmas, around the running mean. */
const BAND_SIGMAS = 2;
/** A later point above the run mean by more than this many sigmas and this fraction rejects it. */
const RISE_SIGMAS = 3;
const RISE_REL = 0.05;
/** A plateau narrower than this (in x units, V) that reaches the last point is not confirmed. */
const MIN_CONFIRMED_WIDTH = 0.1;
const NOISE_REL = 0.2;
const NOISE_SIGMA = 3;

interface Sample {
  x: number;
  rate: number;
  sigma: number;
  counts: number;
}

function sample(p: PlateauPoint, m: PlateauMetric): Sample {
  const floor = 60 / Math.max(p.seconds, 1e-9);
  if (m.metric === "coincidences") {
    return {
      x: p.x,
      rate: p.ratePerMin,
      sigma: Math.max(p.sigmaPerMin, floor),
      counts: p.coincidences,
    };
  }
  return {
    x: p.x,
    rate: p.singlesPerMin[m.channel] ?? 0,
    sigma: Math.max(p.singlesSigmaPerMin[m.channel] ?? 0, floor),
    counts: p.singles[m.channel] ?? 0,
  };
}

function fmt(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

export function suggestOperatingPoint(
  points: readonly PlateauPoint[],
  options: PlateauMetric,
  unit = "V",
): OperatingPoint | null {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  const s = sorted.map((p) => sample(p, options));
  for (let i = 0; i + MIN_RUN <= s.length; i++) {
    let end = i; // last index in the run
    let sum = s[i]?.rate ?? 0;
    let varSum = (s[i]?.sigma ?? 0) ** 2;
    for (let k = i + 1; k < s.length; k++) {
      const n = k - i;
      const mean = sum / n;
      const sigmaMean = Math.sqrt(varSum) / n;
      const cur = s[k] as Sample;
      const tolerance = Math.max(
        BAND_SIGMAS * Math.sqrt(cur.sigma ** 2 + sigmaMean ** 2),
        MIN_TOLERANCE * mean,
      );
      if (Math.abs(cur.rate - mean) > tolerance) break;
      end = k;
      sum += cur.rate;
      varSum += cur.sigma ** 2;
    }
    const n = end - i + 1;
    if (n < MIN_RUN) continue;
    const run = s.slice(i, end + 1);
    const mean = run.reduce((a, q) => a + q.rate, 0) / n;
    const counts = run.reduce((a, q) => a + q.counts, 0);
    if (!(mean > 0) || counts < MIN_COUNTS) continue;
    const sigmaMean = Math.sqrt(run.reduce((a, q) => a + q.sigma ** 2, 0)) / n;
    const risesAfter = s
      .slice(end + 1)
      .some(
        (q) =>
          q.rate - mean > RISE_SIGMAS * Math.hypot(q.sigma, sigmaMean) &&
          q.rate - mean > RISE_REL * mean,
      );
    if (risesAfter || slopes(run, mean)) continue;
    return describe(sorted, s, i, end, mean, options, unit);
  }
  return null;
}

/** True when a weighted line fit through the run has a significant, non-negligible slope. */
function slopes(run: readonly Sample[], mean: number): boolean {
  let sw = 0;
  let swx = 0;
  let swy = 0;
  for (const q of run) {
    const w = 1 / q.sigma ** 2;
    sw += w;
    swx += w * q.x;
    swy += w * q.rate;
  }
  const xm = swx / sw;
  const ym = swy / sw;
  let sxx = 0;
  let sxy = 0;
  for (const q of run) {
    const w = 1 / q.sigma ** 2;
    sxx += w * (q.x - xm) ** 2;
    sxy += w * (q.x - xm) * (q.rate - ym);
  }
  if (!(sxx > 0)) return false;
  const b = sxy / sxx;
  const sigmaB = 1 / Math.sqrt(sxx);
  const width = (run[run.length - 1] as Sample).x - (run[0] as Sample).x;
  return Math.abs(b) > BAND_SIGMAS * sigmaB && Math.abs(b) * width > MIN_TOLERANCE * mean;
}

function noiseFrom(sorted: readonly PlateauPoint[], i: number, m: PlateauMetric): number | null {
  const ch = m.channel;
  if (ch === undefined) return null;
  const start = sorted[i] as PlateauPoint;
  const s0 = start.singlesPerMin[ch] ?? 0;
  const c0 = start.ratePerMin;
  if (!(s0 > 0) || !(c0 > 0)) return null;
  const ss0 = start.singlesSigmaPerMin[ch] ?? 0;
  for (let j = i + 1; j < sorted.length; j++) {
    const p = sorted[j] as PlateauPoint;
    const sj = p.singlesPerMin[ch] ?? 0;
    const ssj = p.singlesSigmaPerMin[ch] ?? 0;
    const relS = (sj - s0) / s0;
    const relC = (p.ratePerMin - c0) / c0;
    const sigS = Math.hypot(ssj / s0, (sj * ss0) / (s0 * s0));
    const sigC = Math.hypot(p.sigmaPerMin / c0, (p.ratePerMin * start.sigmaPerMin) / (c0 * c0));
    const diff = relS - relC;
    if (diff > NOISE_REL && diff > NOISE_SIGMA * Math.hypot(sigS, sigC)) return p.x;
  }
  return null;
}

function describe(
  sorted: readonly PlateauPoint[],
  s: readonly Sample[],
  i: number,
  end: number,
  mean: number,
  m: PlateauMetric,
  unit: string,
): OperatingPoint {
  const x = (s[i] as Sample).x;
  const toX = (s[end] as Sample).x;
  const next = s[i + 1]?.x ?? x;
  const noise = noiseFrom(sorted, i, m);
  const what = m.metric === "coincidences" ? "coincidence" : `channel ${String(m.channel)} singles`;
  let reason =
    `The ${what} rate stays within 2 sigma (at least 2 %) of its mean (${fmt(mean)} per minute) from ` +
    `${fmt(x)} ${unit} to ${fmt(toX)} ${unit} (${String(end - i + 1)} points), so the plateau ` +
    `starts at ${fmt(x)} ${unit}; the manual advises a setting not far after its start`;
  reason +=
    noise === null
      ? "."
      : `, and singles rise faster than coincidences from ${fmt(noise)} ${unit} (noise region), so do not go that high.`;
  const confirmed = end < s.length - 1 || toX - x >= MIN_CONFIRMED_WIDTH - 1e-9;
  if (!confirmed) {
    reason += ` No point was measured above ${fmt(toX)} ${unit}: measure at higher values to confirm that the rate stays flat.`;
  }
  return {
    x,
    reason,
    plateauFromX: x,
    plateauToX: toX,
    pointsInPlateau: end - i + 1,
    noiseFromX: noise,
    uncertainty: Math.abs(next - x) / 2,
    confirmed,
  };
}
