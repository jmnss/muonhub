/** Absolute event time from the GPS words (manual Appendix D; spec 0093 FR2). */
import type { EventWords } from "./words.js";

/**
 * UTC epoch milliseconds of the trigger, or `null` when the GPS is not valid, the clock is not
 * measured, the trigger is still initialising (`00000000`), the 1PPS is out of tolerance (status 0x8),
 * trigger - pps is 1.05 s of ticks or more, or the date or time is unparseable.
 * UTC second = round(HHMMSS.mmm + delay/1000); then + ((trigger - pps) mod 2^32) / hz.
 */
export function eventGpsTimeMs(w: EventWords, clockHz: number | null): number | null {
  if (!w.gpsValid || w.ppsOutOfTolerance || clockHz === null || clockHz <= 0 || w.trigger === 0)
    return null;
  const t = /^(\d{2})(\d{2})(\d{2})\.(\d{3})$/.exec(w.gpsTime);
  const d = /^(\d{2})(\d{2})(\d{2})$/.exec(w.gpsDate);
  if (!t || !d) return null;
  const [hh, mm, ss, mmm] = [t[1], t[2], t[3], t[4]].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const [dd, mo, yy] = [d[1], d[2], d[3]].map(Number) as [number, number, number];
  if (hh > 23 || mm > 59 || ss > 60 || dd < 1 || dd > 31 || mo < 1 || mo > 12) return null;
  const sinceTicks = (w.trigger - w.pps) >>> 0;
  if (sinceTicks >= clockHz * 1.05) return null; // implausible: more than a second since the 1PPS
  const secondOfDay = Math.round(hh * 3600 + mm * 60 + ss + mmm / 1000 + w.ppsDelayMs / 1000);
  const dayMs = Date.UTC(2000 + yy, mo - 1, dd);
  const sinceSecondMs = (sinceTicks / clockHz) * 1000;
  return dayMs + secondOfDay * 1000 + sinceSecondMs;
}
