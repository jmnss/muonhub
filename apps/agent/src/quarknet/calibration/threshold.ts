/**
 * Threshold suggestion (spec 0093 FR4). Pure and deterministic: the same points give the same
 * answer, whatever their order.
 *
 * The QuarkNet CRMD manual (ch. 2, Figure 12) says to plot a channel's singles rate against its
 * threshold: the rate falls quickly while noise dominates, then bends at a "kink" after which it
 * falls much more slowly, and "operating slightly above this value is probably the optimum".
 * (A coincidence plateau is the wrong tool here: coincidences are flat in threshold, so the plateau
 * rule would always answer with the noisiest, lowest setting. The plateau rule stays for HV.)
 *
 * ## The rule (explainable in one sentence)
 * Fit ln(singles rate) of the scanned channel against threshold as two straight segments that share
 * one measured breakpoint (exhaustive search over the breakpoints, weighted least squares with
 * sigma of ln(rate) = 1/sqrt(N)); if the first segment falls at least twice as fast as the second
 * AND faster by more than 2 sigma of the two slope estimates, the breakpoint is the kink and the
 * suggestion is one scan step above it; otherwise there is no suggestion.
 *
 * Details: each segment needs at least 3 points (so at least 5 points with a positive count are
 * required); the breakpoint with the smallest total chi-squared wins, the lowest one on a tie.
 * The significance test is on the slopes only, not on the improvement over one line, because the
 * manual's criterion is "much slower fall", and 2x is the smallest ratio a person sees as a bend
 * on a log plot.
 *
 * ## Efficiency check
 * The coincidence rate is not used to find the kink, but a threshold set too high loses real coincidences (muon-like).
 * If the coincidence rate at the suggested threshold is lower than the mean of the lower-threshold
 * points by more than 2 sigma (combined), a warning says so; the suggestion is still returned.
 */
import type { PlateauPoint } from "./plateau.js";

export interface ThresholdOptions {
  channel: 0 | 1 | 2 | 3;
  /** The scan step in mV: the suggestion is the kink plus one step. */
  stepMv: number;
}

export interface ThresholdSuggestion {
  /** Suggested threshold in mV; null when the curve shows no significant kink. */
  x: number | null;
  /** One or two sentences for the screen (the explanation, or why there is no suggestion). */
  reason: string;
  /** The breakpoint of the fit in mV; null when there is no suggestion. */
  kinkMv: number | null;
  /** Resolution of the choice in mV (half a step); null when there is no suggestion. */
  uncertainty: number | null;
  /** Slopes of ln(rate) per mV (negative = falling) of the steep and the shallow segment. */
  slopes: { steepPerMv: number; shallowPerMv: number } | null;
  /** Efficiency-loss warnings (empty when none). */
  warnings: string[];
}

const MIN_SEGMENT = 3;
/** The steep segment must fall at least this many times faster than the shallow one. */
const MIN_RATIO = 2;
/** ... and by more than this many sigma of the difference of the two slope estimates. */
const MIN_SIGMAS = 2;
const COINC_SIGMAS = 2;

interface P {
  x: number;
  y: number;
  w: number;
}

interface Fit {
  slope: number;
  sigmaSlope: number;
  chi2: number;
}

function fitLine(pts: readonly P[]): Fit {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sw += p.w;
    sx += p.w * p.x;
    sy += p.w * p.y;
  }
  const mx = sx / sw;
  const my = sy / sw;
  let sxx = 0;
  let sxy = 0;
  for (const p of pts) {
    sxx += p.w * (p.x - mx) ** 2;
    sxy += p.w * (p.x - mx) * (p.y - my);
  }
  const slope = sxy / sxx;
  let chi2 = 0;
  for (const p of pts) chi2 += p.w * (p.y - my - slope * (p.x - mx)) ** 2;
  return { slope, sigmaSlope: Math.sqrt(1 / sxx), chi2 };
}

const fmt = (n: number): string => String(Math.round(n * 1000) / 1000);

function none(reason: string): ThresholdSuggestion {
  return { x: null, reason, kinkMv: null, uncertainty: null, slopes: null, warnings: [] };
}

export function suggestThreshold(
  points: readonly PlateauPoint[],
  options: ThresholdOptions,
): ThresholdSuggestion {
  const ch = options.channel;
  const sorted = [...points].sort((a, b) => a.x - b.x);
  const fitted: P[] = [];
  const usable: PlateauPoint[] = [];
  for (const p of sorted) {
    const n = p.singles[ch] ?? 0;
    const rate = p.singlesPerMin[ch] ?? 0;
    if (!(n > 0) || !(rate > 0)) continue;
    fitted.push({ x: p.x, y: Math.log(rate), w: n });
    usable.push(p);
  }
  if (fitted.length < 2 * MIN_SEGMENT - 1) {
    return none(
      `Not enough points to look for a noise kink: the singles curve needs at least ${String(2 * MIN_SEGMENT - 1)} points with counts (it has ${String(fitted.length)}). Keep the manual default of 300 mV or scan a wider range.`,
    );
  }
  let best: { k: number; left: Fit; right: Fit } | null = null;
  for (let k = MIN_SEGMENT - 1; k <= fitted.length - MIN_SEGMENT; k++) {
    const left = fitLine(fitted.slice(0, k + 1));
    const right = fitLine(fitted.slice(k));
    if (best === null || left.chi2 + right.chi2 < best.left.chi2 + best.right.chi2 - 1e-12) {
      best = { k, left, right };
    }
  }
  const b = best as { k: number; left: Fit; right: Fit };
  const steep = -b.left.slope;
  const shallow = -b.right.slope;
  const sigma = Math.hypot(b.left.sigmaSlope, b.right.sigmaSlope);
  const significant =
    steep > 0 && steep >= MIN_RATIO * Math.max(shallow, 0) && steep - shallow > MIN_SIGMAS * sigma;
  if (!significant) {
    return none(
      `The singles curve shows no clear noise kink: the best two-segment fit bends at ${fmt(
        (fitted[b.k] as P).x,
      )} mV but the first part falls ${fmt(steep * 100)} and the rest ${fmt(shallow * 100)} (ln rate per 100 mV), not at least ${String(MIN_RATIO)} times faster and ${String(MIN_SIGMAS)} sigma apart. Re-run after setting the HV plateau, or keep the manual default of 300 mV.`,
    );
  }
  const kink = (fitted[b.k] as P).x;
  const x = kink + options.stepMv;
  const warnings: string[] = [];
  const at = usable.reduce((a, p) => (Math.abs(p.x - x) < Math.abs(a.x - x) ? p : a));
  const lower = sorted.filter((p) => p.x < at.x);
  if (lower.length > 0) {
    const mean = lower.reduce((a, p) => a + p.ratePerMin, 0) / lower.length;
    const sigmaMean = Math.sqrt(lower.reduce((a, p) => a + p.sigmaPerMin ** 2, 0)) / lower.length;
    const drop = mean - at.ratePerMin;
    if (drop > COINC_SIGMAS * Math.hypot(at.sigmaPerMin, sigmaMean)) {
      warnings.push(
        `The coincidence rate at ${fmt(at.x)} mV (${fmt(at.ratePerMin)} per minute) is below the mean of the lower thresholds (${fmt(mean)} per minute) by more than ${String(COINC_SIGMAS)} sigma: a threshold this high may be losing real coincidences (muon-like; efficiency loss).`,
      );
    }
  }
  return {
    x,
    kinkMv: kink,
    uncertainty: options.stepMv / 2,
    slopes: { steepPerMv: b.left.slope, shallowPerMv: b.right.slope },
    warnings,
    reason:
      `The channel ${String(ch)} singles rate falls ${fmt(steep / Math.max(shallow, 1e-12))} times faster ` +
      `below ${fmt(kink)} mV than above it (noise dominates, then the curve bends), so the kink is at ` +
      `${fmt(kink)} mV and the manual's "slightly above" is ${fmt(x)} mV.`,
  };
}
