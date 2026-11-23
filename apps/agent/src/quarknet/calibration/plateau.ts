/**
 * Plateau detection for the HV scan (spec 0093 FR4). Pure and deterministic: the same points
 * always give the same answer, whatever their order. x is in volts.
 *
 * ## The rule (explainable in one sentence)
 * Sort the points by x. A plateau is the first run of at least three consecutive points, each
 * within 2 sigma (at least 2 %) of the running mean of the run before it, that ALSO proves it is
 * flat: it spans at least 0.2 V (three of the manual's 0.1 V steps), the 95 % upper bound of its
 * weighted straight-line slope, (|b| + 2 sigma_b) * 0.1 V, is at most 5 % of its mean rate, and
 * no point measured above it is higher than its mean by more than 3 sigma and 5 %.
 *
 * Why a proof of flatness, not a failure to see a slope (physicist review, 2026-11-23): on the
 * lab board channel 1 rose by 21 % per 0.1 V over 0.70-0.88 V with no curvature, and a rule that
 * only rejected a *significant* slope still found a "plateau" on 86 % of simulated scans of such a
 * line; with this rule it finds none, and a sigmoid's plateau is still found. 5 % per 0.1 V
 * leaves room for the small residual slope of a real scintillator plateau (corner-clipping muons,
 * Cherenkov light in the light guide or glass, shower partners).
 *
 * The 2 sigma band with a 2 % floor: a true flat curve leaves a 1 sigma band 32 % of the time, and
 * with tens of thousands of counts a pure sigma test rejects any real slope. A run needs a positive
 * mean and at least 10 counts in total. A rate is never given a sigma below one count per point.
 *
 * ## The suggestion
 * The manual says to set the voltage "not far after the plateau begins", and that near the centre
 * of the plateau drift effects are smallest; the first point of the run can sit on the knee. The
 * suggestion is the first measured point at least 0.1 V above the plateau start (never past its
 * end), kept below the noise region when there is one.
 *
 * ## Noise region (advisory)
 * Beyond the plateau start, the first point whose singles rate has risen by more than 100 %
 * (relative to the start point) faster than the coincidence rate, and by more than 3 sigma of that
 * difference, is reported as `noiseFromX`. Singles rising faster than coincidences is normal on a
 * plateau (gammas, dark noise), so a smaller margin would flag almost every next point.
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
  /** Fitted slope of the plateau, and its 95 % upper bound, as a fraction of the mean per 0.1 V. */
  slopePerStep: number;
  slopeUpperPerStep: number;
  /** First x past the plateau start where singles rise much faster than coincidences; null if none. */
  noiseFromX: number | null;
  /** Half of the spacing to the next point (the resolution of the choice). */
  uncertainty: number;
}

const MIN_RUN = 3;
const MIN_COUNTS = 10;
/** Smallest tolerance around the running mean, as a fraction of it (see the rule above). */
const MIN_TOLERANCE = 0.02;
/** Width of the band, in sigmas, around the running mean. */
const BAND_SIGMAS = 2;
/** The manual's HV step, in volts: the unit of the slope bound and of the suggestion offset. */
const STEP_V = 0.1;
/** A plateau spans at least this many volts. */
const MIN_WIDTH_V = 0.2;
/** Upper bound (|b| + 2 sigma_b) * STEP_V must be at most this fraction of the mean. */
const MAX_SLOPE_PER_STEP = 0.05;
const SLOPE_SIGMAS = 2;
/** A later point above the run mean by more than this many sigmas and this fraction rejects it. */
const RISE_SIGMAS = 3;
const RISE_REL = 0.05;
const NOISE_REL = 1.0;
const NOISE_SIGMA = 3;
const EPS = 1e-9;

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
    const width = (s[end] as Sample).x - (s[i] as Sample).x;
    if (width < MIN_WIDTH_V - EPS) continue;
    const fit = slopeOf(run);
    if (fit === null) continue;
    const upper = ((Math.abs(fit.b) + SLOPE_SIGMAS * fit.sigmaB) * STEP_V) / mean;
    if (upper > MAX_SLOPE_PER_STEP) continue;
    const sigmaMean = Math.sqrt(run.reduce((a, q) => a + q.sigma ** 2, 0)) / n;
    const risesAfter = s
      .slice(end + 1)
      .some(
        (q) =>
          q.rate - mean > RISE_SIGMAS * Math.hypot(q.sigma, sigmaMean) &&
          q.rate - mean > RISE_REL * mean,
      );
    if (risesAfter) continue;
    return describe(sorted, s, i, end, mean, (fit.b * STEP_V) / mean, upper, options, unit);
  }
  return null;
}

/** Weighted (1/sigma^2) straight-line fit of rate against x: slope and its standard error. */
function slopeOf(run: readonly Sample[]): { b: number; sigmaB: number } | null {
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
  if (!(sxx > 0)) return null;
  return { b: sxy / sxx, sigmaB: 1 / Math.sqrt(sxx) };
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

function pct(f: number): string {
  return `${String(Math.round(f * 1000) / 10)} %`;
}

function describe(
  sorted: readonly PlateauPoint[],
  s: readonly Sample[],
  i: number,
  end: number,
  mean: number,
  slopePerStep: number,
  slopeUpperPerStep: number,
  m: PlateauMetric,
  unit: string,
): OperatingPoint {
  const from = (s[i] as Sample).x;
  const toX = (s[end] as Sample).x;
  const noise = noiseFrom(sorted, i, m);
  // first measured point at least one step above the start, never past the end of the plateau
  let k = i;
  while (k < end && (s[k] as Sample).x < from + STEP_V - EPS) k++;
  // keep it below the noise region when there is one
  while (k > i && noise !== null && (s[k] as Sample).x >= noise - EPS) k--;
  const x = (s[k] as Sample).x;
  const next = s[k + 1]?.x ?? x;
  const what = m.metric === "coincidences" ? "coincidence" : `channel ${String(m.channel)} singles`;
  let reason =
    `The ${what} rate is flat from ${fmt(from)} ${unit} to ${fmt(toX)} ${unit} ` +
    `(${String(end - i + 1)} points, mean ${fmt(mean)} per minute, fitted slope ` +
    `${pct(slopePerStep)} per 0.1 ${unit}, 95 % upper bound ${pct(slopeUpperPerStep)}), so the ` +
    `plateau starts at ${fmt(from)} ${unit}; the suggestion is about one step (0.1 ${unit}) above ` +
    `its start, as the manual advises`;
  reason +=
    noise === null
      ? "."
      : `; singles rise much faster than coincidences from ${fmt(noise)} ${unit} (possible noise), so stay below it.`;
  return {
    x,
    reason,
    plateauFromX: from,
    plateauToX: toX,
    pointsInPlateau: end - i + 1,
    slopePerStep,
    slopeUpperPerStep,
    noiseFromX: noise,
    uncertainty: Math.abs(next - x) / 2,
  };
}
