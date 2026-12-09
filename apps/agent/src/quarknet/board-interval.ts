/**
 * The length of a scaler interval by the board's own clock. The board prints each periodic status
 * line at a 1PPS edge, with its clock word (`HHMMSS`, GPS time or, without a fix, its own clock) and
 * the CPLD count at that edge. Two consecutive lines therefore bound the interval in whole seconds of
 * the board, with no computer-clock jitter (under WSL the host stamps scatter by up to about 0.6 s).
 * On 2026-11-23 the LEOPARD board's intervals were 60 or 61 s, and 72 of them summed to 4332 s by the
 * board against 4333 s by the computer.
 */
const DAY_S = 86_400;
/** The CPLD counter wraps every 2^32 ticks: 171.8 s at 25 MHz. */
const COUNTER_LIMIT_S = 160;
const TOLERANCE_S = 0.5;

export interface BoardDisplay {
  gpsUtc: string;
  ppsTime: number;
}

const secondsOfDay = (hhmmss: string): number | null => {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(hhmmss);
  if (m === null) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};

/** Whole seconds between two displays, or null when the board's two clocks disagree. */
export function boardIntervalSeconds(
  prev: BoardDisplay,
  next: BoardDisplay,
  hz: number,
): number | null {
  const a = secondsOfDay(prev.gpsUtc);
  const b = secondsOfDay(next.gpsUtc);
  if (a === null || b === null) return null;
  const byClock = (b - a + DAY_S) % DAY_S;
  if (byClock === 0) return null;
  if (byClock >= COUNTER_LIMIT_S) return byClock;
  const byCounter = ((next.ppsTime - prev.ppsTime) >>> 0) / hz;
  return Math.abs(byCounter - byClock) <= TOLERANCE_S ? byClock : null;
}

const TWO32 = 2 ** 32;

/**
 * Counter ticks between two events from their 32-bit counter words. The counter wraps every 171.8 s;
 * the computer's elapsed time says how many times, and is good enough for that unless it is off by
 * more than 85 s. The result is exact to the tick (40 ns).
 */
export function ticksBetween(
  prevWord: number,
  word: number,
  hostElapsedMs: number,
  hz: number,
): number {
  const delta = (word - prevWord) >>> 0;
  const turns = Math.max(0, Math.round(((hostElapsedMs / 1000) * hz - delta) / TWO32));
  return delta + turns * TWO32;
}
