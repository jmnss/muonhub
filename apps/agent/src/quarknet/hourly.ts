/**
 * Coincidence and singles rates per UTC hour from the board's hardware counters (spec 0093 FR3).
 * Without GPS the computer's clock makes single minutes uncertain by up to about 1.7 %; over an hour
 * that falls below 0.03 %, and the lengths here are the board's own (`boardSeconds`), so the hourly
 * rate does not depend on the computer at all. Only interval counts are used (`resetBefore`), never
 * intervals where events were lost on the way (they say nothing about the counter, but they mark a
 * fault in that interval).
 */
import { checkScalers } from "./daq-check.js";

export interface HourlyInterval {
  startMs: number;
  endMs: number;
  s: readonly number[];
  resetBefore: boolean;
  received?: number | undefined;
  boardSeconds?: number | undefined;
}

export interface HourRow {
  hourMs: number;
  intervals: number;
  /** Sum of the used intervals' lengths by the board's clock. */
  seconds: number;
  /** Fraction of the hour those seconds cover. */
  coverage: number;
  coincidences: number;
  perMin: number | null;
  errPerMin: number | null;
  singlesPerMin: (number | null)[];
  lostIntervals: number;
  /** Used, but with no events-received count to check them against. */
  uncheckedIntervals: number;
  /** Interval counts whose length by the board's clock is unknown: not used. */
  untimedIntervals: number;
}

const HOUR_MS = 3_600_000;

/** An interval belongs to the hour that holds its middle. Hours come out in order. */
export function hourlyRates(intervals: readonly HourlyInterval[]): HourRow[] {
  const hours = new Map<number, HourRow & { singles: number[] }>();
  for (const i of intervals) {
    if (!i.resetBefore) continue;
    const hourMs = Math.floor((i.startMs + i.endMs) / 2 / HOUR_MS) * HOUR_MS;
    let h = hours.get(hourMs);
    if (h === undefined) {
      h = {
        hourMs,
        intervals: 0,
        seconds: 0,
        coverage: 0,
        coincidences: 0,
        perMin: null,
        errPerMin: null,
        singlesPerMin: [],
        singles: [0, 0, 0, 0],
        lostIntervals: 0,
        uncheckedIntervals: 0,
        untimedIntervals: 0,
      };
      hours.set(hourMs, h);
    }
    const s4 = i.s[4] ?? 0;
    const check = checkScalers(s4, i.received ?? null);
    if (check === "lost") {
      h.lostIntervals += 1;
      continue;
    }
    if (i.boardSeconds === undefined) {
      h.untimedIntervals += 1;
      continue;
    }
    if (check === "unknown") h.uncheckedIntervals += 1;
    h.intervals += 1;
    h.seconds += i.boardSeconds;
    h.coincidences += s4;
    for (let ch = 0; ch < 4; ch++) h.singles[ch] = (h.singles[ch] ?? 0) + (i.s[ch] ?? 0);
  }
  return [...hours.values()]
    .sort((a, b) => a.hourMs - b.hourMs)
    .map(({ singles, ...h }) => {
      const perSecond = (n: number): number | null => (h.seconds > 0 ? (n / h.seconds) * 60 : null);
      return {
        ...h,
        coverage: h.seconds / 3600,
        perMin: perSecond(h.coincidences),
        errPerMin: perSecond(Math.sqrt(h.coincidences)),
        singlesPerMin: singles.map(perSecond),
      };
    });
}
