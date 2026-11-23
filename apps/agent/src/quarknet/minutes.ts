/**
 * Complete minutes from QuarkNet triggers (spec 0093 FR3).
 *
 * A minute is emitted only when the whole minute was observed: the first and last partial minutes
 * are discarded (and counted), and minutes touching a coverage gap (disconnect) are never emitted
 * as zero. A covered minute with no triggers IS emitted with 0 coincidences: zero events is a real
 * measurement when the detector was listening. Timed triggers are bucketed by GPS UTC minute,
 * untimed ones by host minute, and a minute with any untimed trigger has `timing: "partial"`.
 * Every time passed in (GPS, host, env, gaps) is one timeline of epoch ms; the caller keeps the
 * host clock close to GPS time, and a minute is keyed by the time it was bucketed with.
 */
import type { QnMinute } from "./store.js";

const MINUTE = 60_000;
const floorMin = (ms: number): number => Math.floor(ms / MINUTE) * MINUTE;

interface Bucket {
  coincidences: number;
  untimed: number;
  orphans: number;
  pSum: number;
  pN: number;
  tSum: number;
  tN: number;
}
const empty = (): Bucket => ({
  coincidences: 0,
  untimed: 0,
  orphans: 0,
  pSum: 0,
  pN: 0,
  tSum: 0,
  tN: 0,
});

export class QnMinuteBuilder {
  private readonly buckets = new Map<number, Bucket>();
  private readonly gaps: Array<[number, number]> = [];
  /** First instant observed; minutes starting before it are partial. */
  private first: number | null = null;
  /** Next minute start not yet decided (emitted or skipped). */
  private next: number | null = null;
  private discardedCount = 0;
  private lateCount = 0;
  private gapSkipped = 0;
  private readonly lateTs = new Set<number>();

  constructor(private readonly o: { deviceId: string; sessionId: string }) {}

  /** Partial first/last minutes dropped. */
  get discarded(): number {
    return this.discardedCount;
  }
  /** Items that arrived for a minute already decided (emitted or skipped); never silently lost. */
  get late(): number {
    return this.lateCount;
  }
  /**
   * Decided minutes (emitted or skipped) that later received items, oldest first. A stored minute
   * is never rewritten (ADR-006), so these are the minutes whose stored value is known to be short.
   */
  get lateMinutes(): number[] {
    return [...this.lateTs].sort((a, b) => a - b);
  }
  /** Minutes not emitted because they touched a coverage gap. */
  get gapMinutes(): number {
    return this.gapSkipped;
  }

  private see(at: number): void {
    if (this.next !== null) return;
    this.first = at;
    const m = floorMin(at);
    // On a boundary the first minute is whole; otherwise it is partial and is skipped.
    this.next = at === m ? m : m + MINUTE;
    if (at !== m) this.discardedCount += 1;
  }

  private bucket(at: number): Bucket | null {
    this.see(at);
    const m = floorMin(at);
    if (this.next !== null && m < this.next) {
      // Inside the discarded first minute is expected; anything else is late.
      if (this.first !== null && m === floorMin(this.first) && this.first !== m) return null;
      this.lateCount += 1;
      this.lateTs.add(m);
      return null;
    }
    let b = this.buckets.get(m);
    if (b === undefined) {
      b = empty();
      this.buckets.set(m, b);
    }
    return b;
  }

  addTrigger(gpsMs: number | null, hostMs: number): void {
    const b = this.bucket(gpsMs ?? hostMs);
    if (b === null) return;
    b.coincidences += 1;
    if (gpsMs === null) b.untimed += 1;
  }

  /** A multi-line continuation that belonged to no trigger. */
  addOrphan(at: number): void {
    const b = this.bucket(at);
    if (b !== null) b.orphans += 1;
  }

  /** Pressure (mbar = hPa) and temperature readings; the minute value is their arithmetic mean. */
  addEnv(at: number, pressureMbar?: number, temperatureC?: number): void {
    const b = this.bucket(at);
    if (b === null) return;
    if (pressureMbar !== undefined && Number.isFinite(pressureMbar)) {
      b.pSum += pressureMbar;
      b.pN += 1;
    }
    if (temperatureC !== undefined && Number.isFinite(temperatureC)) {
      b.tSum += temperatureC;
      b.tN += 1;
    }
  }

  /** No lines at all between `fromMs` and `toMs` (e.g. a disconnect): those minutes are not zero. */
  gap(fromMs: number, toMs: number): void {
    this.see(fromMs);
    if (toMs > fromMs) this.gaps.push([fromMs, toMs]);
  }

  /** Emits every minute that is complete at `nowMs` (also marks the start of coverage). */
  advance(nowMs: number): QnMinute[] {
    this.see(nowMs);
    const out: QnMinute[] = [];
    if (this.next === null) return out;
    while (this.next + MINUTE <= nowMs) {
      const ts = this.next;
      this.next += MINUTE;
      const b = this.buckets.get(ts);
      this.buckets.delete(ts);
      if (this.gaps.some(([f, t]) => f < ts + MINUTE && t > ts)) {
        this.gapSkipped += 1;
        continue;
      }
      const x = b ?? empty();
      out.push({
        deviceId: this.o.deviceId,
        ts,
        sessionId: this.o.sessionId,
        coincidences: x.coincidences,
        untimed: x.untimed,
        timing: x.untimed > 0 ? "partial" : "full",
        ...(x.pN > 0 ? { pressureMbar: x.pSum / x.pN } : {}),
        ...(x.tN > 0 ? { temperatureC: x.tSum / x.tN } : {}),
        orphans: x.orphans,
      });
    }
    const next = this.next;
    this.gaps.splice(0, this.gaps.length, ...this.gaps.filter(([, t]) => t > next));
    return out;
  }

  /** Session end: emits what is complete, discards the trailing partial minute and resets. */
  close(atMs: number): QnMinute[] {
    const out = this.advance(atMs);
    // The minute holding `atMs` is partial, unless the whole session fits in the first one (already counted).
    if (this.next !== null && atMs !== floorMin(atMs) && floorMin(atMs) >= this.next) {
      this.discardedCount += 1;
    }
    this.buckets.clear();
    return out;
  }
}
