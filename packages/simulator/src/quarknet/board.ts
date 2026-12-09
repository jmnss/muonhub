/**
 * Virtual QuarkNet CRMD 6000 board (spec 0093 FR5, building on spec 0086 conventions).
 *
 * The board is a deterministic, seeded `LineSource`: the same seed and the same sequence of
 * `write`/`setHv`/`powerCycle` calls at the same clock readings produce byte-identical output.
 * It answers the command grammar observed at LEOPARD (`docs/science/SERIAL-FORMATS.md` section 6)
 * and reproduces the 16-word event lines. Everything it emits is synthetic; the first line is
 * `SYNTHETIC_COMMENT`. The simulator never imports from `apps/agent`.
 *
 * Time. Simulated time is `(nowMs() - startMs) * speed`. The board is lazy: it generates what
 * happened between two observations (a `write`, `setHv`, `powerCycle`, `drainLines` or an
 * iterator pull) when the next one occurs, so rates are constant inside each generated segment
 * (segments are split at status-line times). Lines are CR LF terminated.
 *
 * Commands end with CR. An LF received before a command is part of that command, which then
 * answers ` Syntax Err?` (observed: after `CR LF` only the first command works). Each command
 * line is echoed, then the reply follows. Not implemented (they answer ` Syntax Err?`, which is
 * wrong for the real board): the help pages `HE H1 HB HS HT`, `VE`, `VG`, `V2` is a constant.
 *
 * ## Rate model
 *
 * Per channel i, in counts per minute, with HV in volts and the discriminator threshold in mV:
 *
 *     singles_i = base_i * eff(hv_i) * thr(th_i) + noise(hv_i)
 *     eff(v)    = 1 / (1 + exp(-(v - V_MID) / V_WIDTH))          logistic plateau curve
 *     thr(th)   = exp(-(th - THR_REF_MV) / THR_SCALE_MV)          falling exponential
 *     noise(v)  = NOISE_AT_REF * exp((v - NOISE_V_REF) / NOISE_WIDTH)   steep above ~1.1 V
 *
 * Triggers (the coincidence count, `S4` and the event lines) depend on the fold F in C0 bits 5,4
 * (F = bits + 1) and the enabled channels E (C0 bits 3-0):
 *
 *   - F = 1: every single in E triggers, so the rate is the sum of `singles_i`.
 *   - F >= 2: for F = 2 with channels 0 and 1 enabled there is a true coincidence from cosmic
 *     tracks crossing both paddles: `C * p0 * p1`, `p_i = min(1, eff(hv_i) * thr(th_i))`.
 *   - F >= 2: accidentals for every subset of F enabled channels: `F * tau^(F-1) * prod(R_i)`
 *     (`2 * tau * R0 * R1` for 2-fold), `tau` = the gate width (C2/C3, 10 ns per count).
 *
 * Defaults (`DEFAULT_RATE_MODEL`): `V_MID` 0.75 V, `V_WIDTH` 0.05 V, `THR_REF_MV` 300,
 * `THR_SCALE_MV` 300, `NOISE_AT_REF` 200 /min at `NOISE_V_REF` 1.1 V, `NOISE_WIDTH` 0.08 V.
 * `base_i` and `C` are calibrated at construction so that, at the reference HV
 * [0.85, 0.85, 0, 0] V and the power-up thresholds [650, 925, 925, 20] mV, the singles are
 * `singlesPerMin` = [2500, 630, 0, 0] and the trigger rate is `coincidencePerMin` = 420 (the
 * LEOPARD numbers, 2026-11-23). Channels 2 and 3 have no paddle (zero singles, no true
 * coincidences) unless `singlesPerMin` says otherwise. Counts are Poisson. The model is a
 * smooth plateau curve for testing the calibration assistant, not a detector simulation.
 */
import { Rng } from "../rng.js";
import { SYNTHETIC_COMMENT, type LineSource, type SourceLine } from "../line-source.js";
import {
  BA_LINES,
  SYNTAX_ERR,
  V2_LINES,
  formatDg,
  formatEventLine,
  formatPeriodicScalers,
  formatScalers,
  formatStatus,
  formatTi,
  formatV1,
  formatV3,
  gateNs,
  hex,
  stampFromUptime,
  stampFromUtc,
  type GpsStamp,
} from "./render.js";

type Quad = readonly [number, number, number, number];

const TWO32 = 2 ** 32;

/** Power-up configuration observed on the LEOPARD board. */
export const POWER_UP = {
  c: [0x17, 0x70, 0x0a, 0x00],
  t: [0x00, 0x00, 0x04, 0x00],
  thresholdsMv: [650, 925, 925, 20],
} as const;

export interface RateModel {
  readonly vMid: number;
  readonly vWidth: number;
  readonly thrRefMv: number;
  readonly thrScaleMv: number;
  readonly noiseAtRefPerMin: number;
  readonly noiseVRef: number;
  readonly noiseWidth: number;
  /** HV at which `singlesPerMin` and `coincidencePerMin` are calibrated. */
  readonly refHv: Quad;
  readonly refThresholdsMv: Quad;
  readonly singlesPerMin: Quad;
  readonly coincidencePerMin: number;
}

export const DEFAULT_RATE_MODEL: RateModel = {
  vMid: 0.75,
  vWidth: 0.05,
  thrRefMv: 300,
  thrScaleMv: 300,
  noiseAtRefPerMin: 200,
  noiseVRef: 1.1,
  noiseWidth: 0.08,
  refHv: [0.85, 0.85, 0, 0],
  refThresholdsMv: [650, 925, 925, 20],
  singlesPerMin: [2500, 630, 0, 0],
  coincidencePerMin: 420,
};

export interface RateInput {
  readonly hv: Quad;
  readonly thresholdsMv: Quad;
  /** Control register C0 (channel mask bits 3-0, fold bits 5,4). */
  readonly c0: number;
  readonly gateNs: number;
}

export interface TriggerPattern {
  /** Bit i set: channel i fired. */
  readonly mask: number;
  readonly perMin: number;
}

export interface Rates {
  readonly singlesPerMin: Quad;
  readonly triggersPerMin: number;
  readonly patterns: readonly TriggerPattern[];
}

const eff = (m: RateModel, v: number): number => 1 / (1 + Math.exp(-(v - m.vMid) / m.vWidth));
const thrFactor = (m: RateModel, th: number): number => Math.exp(-(th - m.thrRefMv) / m.thrScaleMv);
const noise = (m: RateModel, v: number): number =>
  m.noiseAtRefPerMin * Math.exp((v - m.noiseVRef) / m.noiseWidth);
const trackEff = (m: RateModel, v: number, th: number): number =>
  Math.min(1, eff(m, v) * thrFactor(m, th));

/** The documented rate model (see the module comment). Pure. */
export function quarkNetRates(i: RateInput, model: RateModel = DEFAULT_RATE_MODEL): Rates {
  const singles = [0, 1, 2, 3].map((ch) => {
    const target = model.singlesPerMin[ch] ?? 0;
    const refHv = model.refHv[ch] ?? 0;
    const refTh = model.refThresholdsMv[ch] ?? 0;
    const base =
      target <= 0
        ? 0
        : Math.max(0, target - noise(model, refHv)) /
          (Math.max(eff(model, refHv), 1e-3) * thrFactor(model, refTh));
    return (
      base * eff(model, i.hv[ch] ?? 0) * thrFactor(model, i.thresholdsMv[ch] ?? 0) +
      noise(model, i.hv[ch] ?? 0)
    );
  }) as unknown as Quad;

  const fold = ((i.c0 >> 4) & 3) + 1;
  const enabled = i.c0 & 0xf;
  const patterns: TriggerPattern[] = [];
  if (fold === 1) {
    for (let ch = 0; ch < 4; ch++) {
      if ((enabled >> ch) & 1) patterns.push({ mask: 1 << ch, perMin: singles[ch] ?? 0 });
    }
  } else {
    if (fold === 2 && (enabled & 3) === 3) {
      const p = (ch: number, v: Quad, th: Quad): number => trackEff(model, v[ch] ?? 0, th[ch] ?? 0);
      const ref =
        p(0, model.refHv, model.refThresholdsMv) * p(1, model.refHv, model.refThresholdsMv);
      const c = ref > 0 ? model.coincidencePerMin / ref : 0;
      patterns.push({
        mask: 3,
        perMin: c * p(0, i.hv, i.thresholdsMv) * p(1, i.hv, i.thresholdsMv),
      });
    }
    const tauS = i.gateNs * 1e-9;
    for (let mask = 1; mask < 16; mask++) {
      if ((mask & enabled) !== mask || popcount(mask) !== fold) continue;
      let prodPerS = 1;
      for (let ch = 0; ch < 4; ch++) if ((mask >> ch) & 1) prodPerS *= (singles[ch] ?? 0) / 60;
      patterns.push({ mask, perMin: fold * tauS ** (fold - 1) * prodPerS * 60 });
    }
  }
  return {
    singlesPerMin: singles,
    triggersPerMin: patterns.reduce((a, p) => a + p.perMin, 0),
    patterns,
  };
}

function popcount(n: number): number {
  let c = 0;
  for (let v = n; v; v >>= 1) c += v & 1;
  return c;
}

function poisson(rng: Rng, lambda: number): number {
  if (!(lambda > 0)) return 0;
  if (lambda < 30) {
    const l = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= rng.uniform();
    } while (p > l);
    return k - 1;
  }
  return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * rng.normal()));
}

export interface VirtualQuarkNetOptions {
  /** Unsigned 32-bit seed. */
  seed: number;
  /** Wall-clock reading in ms (injected). */
  nowMs: () => number;
  /** Nominal CPLD frequency in Hz (default 25e6). */
  cpldHz?: number;
  /** CPLD frequency drift in Hz per hour of uptime (default 0). */
  cpldDriftHzPerHour?: number;
  /** CPLD counter value at power-up (default: seeded random 32-bit value). */
  cpldStartTicks?: number;
  /** Singles per minute per channel at the reference HV and thresholds (default LEOPARD). */
  singlesPerMin?: Quad;
  /** True-coincidence (trigger) rate per minute at the reference point (default 420). */
  coincidencePerMin?: number;
  /** Initial HV in volts per channel (default [0.85, 0.85, 0, 0]). */
  hv?: Quad;
  /** GPS lock (default false, as at LEOPARD). */
  gpsValid?: boolean;
  /** Simulated seconds per wall-clock second (default 1). */
  speed?: number;
  /** UTC instant of power-up when the GPS is valid (default: `nowMs()` at creation). */
  startUtcMs?: number;
  /** Delay between polls while the iterator waits for output (default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Poll interval of the iterator in ms (default 10). */
  pollMs?: number;
}

export interface VirtualQuarkNet extends LineSource {
  /** Feed bytes to the board's serial input (commands end with CR). */
  write(text: string): Promise<void>;
  readonly synthetic: true;
  /** Change the HV of one channel (0..3) live. */
  setHv(channel: number, volts: number): void;
  /** Reset counters and configuration to power-up defaults; emits initialising lines. */
  powerCycle(): void;
  /** Synchronise to the clock and take every pending line (without terminators). */
  drainLines(): string[];
}

interface Queued {
  readonly text: string;
  readonly hostMs: number;
}

const encoder = new TextEncoder();

export function createVirtualQuarkNet(o: VirtualQuarkNetOptions): VirtualQuarkNet {
  const speed = o.speed ?? 1;
  if (!(speed > 0)) throw new RangeError("speed must be > 0");
  const cpldHz = o.cpldHz ?? 25e6;
  const driftPerH = o.cpldDriftHzPerHour ?? 0;
  const gpsValid = o.gpsValid ?? false;
  const wall0 = o.nowMs();
  const utc0 = o.startUtcMs ?? wall0;
  const model: RateModel = {
    ...DEFAULT_RATE_MODEL,
    refHv: o.hv ?? DEFAULT_RATE_MODEL.refHv,
    singlesPerMin: o.singlesPerMin ?? DEFAULT_RATE_MODEL.singlesPerMin,
    coincidencePerMin: o.coincidencePerMin ?? DEFAULT_RATE_MODEL.coincidencePerMin,
  };
  const root = new Rng(o.seed);
  const evRng = root.fork("quarknet-events");
  const cnRng = root.fork("quarknet-counts");
  const pcRng = root.fork("quarknet-power");

  let simNow = 0; // seconds since creation
  let upStart = 0; // simNow at the last power-up
  let startTicks = o.cpldStartTicks ?? pcRng.nextUint32();
  let run = false;
  let c: number[] = [...POWER_UP.c];
  let t: number[] = [...POWER_UP.t];
  let thr: number[] = [...POWER_UP.thresholdsMv];
  const hv: number[] = [...(o.hv ?? DEFAULT_RATE_MODEL.refHv)];
  let scalers = [0, 0, 0, 0, 0];
  let stMode = 0;
  let stPeriodS = 0;
  let nextSt = Infinity;
  let commentPending = true;
  let buffer = "";
  let closed = false;
  const queue: Queued[] = [];

  const hostAt = (sim: number): number => wall0 + (sim * 1000) / speed;
  const emit = (text: string, sim: number): void => {
    queue.push({ text, hostMs: hostAt(sim) });
  };

  /** CPLD counter (not reduced) at simulated time `sim`. */
  const ticksAt = (sim: number): number => {
    const u = Math.max(0, sim - upStart);
    return startTicks + Math.floor(cpldHz * u + (driftPerH * u * u) / 7200);
  };
  const timerAt = (sim: number): number => ticksAt(sim) % TWO32;
  const freqAt = (sim: number): number => cpldHz + (driftPerH * Math.max(0, sim - upStart)) / 3600;
  const stampAt = (sim: number): GpsStamp =>
    gpsValid ? stampFromUtc(utc0 + sim * 1000) : stampFromUptime(sim - upStart);
  const sats = gpsValid ? 5 : 0;
  const DELAY_MS = 42;

  const rates = (): Rates =>
    quarkNetRates(
      {
        hv: hv as unknown as Quad,
        thresholdsMv: thr as unknown as Quad,
        c0: c[0] ?? 0,
        gateNs: gateNs(c),
      },
      model,
    );

  /** Last counter tick of the previous trigger's lines (not reduced). */
  let lastEventTick = -1;

  /**
   * Emits one trigger; false when it falls inside the previous one, which a real board merges into
   * that trigger (its gate is still open), so it is neither a new trigger nor counted again.
   */
  function emitTrigger(sim: number, mask: number): boolean {
    const at = ticksAt(sim);
    // Decided after the lines are drawn, so a merged trigger uses the same random numbers as before
    // and every other trigger of a seeded run stays as it was.
    const merged = at <= lastEventTick;
    const pps = ticksAt(Math.floor(sim - upStart) + upStart) % TWO32;
    const stamp = stampAt(sim);
    const tmc = (): number => Math.min(31, Math.floor(evRng.uniform() * 32));
    interface L {
      tick: number;
      slots: Map<number, number>;
    }
    const first: L = { tick: 0, slots: new Map([[0, 0x80]]) };
    const res: L[] = [];
    const feByTick = new Map<number, L>();
    for (let ch = 0; ch < 4; ch++) {
      if (!((mask >> ch) & 1)) continue;
      const re = ch === 0 ? 0 : evRng.chance(0.3) ? 1 : 0;
      const fe = Math.min(2, re + 1 + (evRng.chance(0.4) ? 1 : 0));
      const reByte = 0x20 | tmc();
      if (ch === 0) first.slots.set(0, 0x80 | reByte);
      else res.push({ tick: re, slots: new Map([[2 * ch, reByte]]) });
      const g = feByTick.get(fe) ?? { tick: fe, slots: new Map<number, number>() };
      g.slots.set(2 * ch + 1, 0x20 | tmc());
      feByTick.set(fe, g);
    }
    let fes = [...feByTick.values()].sort((a, b) => a.tick - b.tick);
    if (1 + res.length + fes.length > 5) {
      const merged: L = { tick: Math.max(...fes.map((g) => g.tick)), slots: new Map() };
      for (const g of fes) for (const [k, v] of g.slots) merged.slots.set(k, v);
      fes = [merged];
    }
    const lines = [first, ...[...res, ...fes].sort((a, b) => a.tick - b.tick)];
    if (merged) return false;
    lastEventTick = at + Math.max(...lines.map((l) => l.tick));
    for (const l of lines) {
      const edges = Array.from({ length: 8 }, (_, k) => l.slots.get(k) ?? 0);
      emit(
        formatEventLine({
          timer: (at + l.tick) % TWO32,
          edges,
          pps,
          stamp,
          valid: gpsValid,
          sats,
          status: 0,
          delayMs: DELAY_MS,
        }),
        sim,
      );
    }
    return true;
  }

  function segment(from: number, to: number): void {
    const dt = to - from;
    if (dt <= 0) return;
    const r = rates();
    for (let ch = 0; ch < 4; ch++) {
      scalers[ch] =
        ((scalers[ch] ?? 0) + poisson(cnRng, ((r.singlesPerMin[ch] ?? 0) * dt) / 60)) % TWO32;
    }
    if (!run) {
      scalers[4] = ((scalers[4] ?? 0) + poisson(cnRng, (r.triggersPerMin * dt) / 60)) % TWO32;
      return;
    }
    const lambda = r.triggersPerMin / 60;
    if (!(lambda > 0)) return;
    let at = from;
    for (;;) {
      at += evRng.exponential(lambda);
      if (at > to) break;
      let pick = evRng.uniform() * r.triggersPerMin;
      let mask = r.patterns[r.patterns.length - 1]?.mask ?? 0;
      for (const p of r.patterns) {
        pick -= p.perMin;
        if (pick <= 0) {
          mask = p.mask;
          break;
        }
      }
      if (emitTrigger(at, mask)) scalers[4] = ((scalers[4] ?? 0) + 1) % TWO32;
    }
  }

  function emitStatus(sim: number): void {
    const ds = [...scalers];
    emit(
      formatStatus({
        pressureMbar: 985.5,
        gpsDegC: 24,
        delayMs: DELAY_MS,
        vccMv: 3320,
        stamp: stampAt(sim),
        valid: gpsValid,
        sats,
        ppsTime: ticksAt(Math.floor(sim - upStart) + upStart) % TWO32,
        codeVersion: "112",
        serial: "7010",
        tmcRegs: "00040000",
        cntlRegs: [3, 2, 1, 0].map((i) => hex(c[i] ?? 0, 2)).join(""),
      }),
      sim,
    );
    emit(formatPeriodicScalers(ds), sim);
    if (stMode === 3) scalers = [0, 0, 0, 0, 0];
  }

  function advanceTo(target: number): void {
    while (simNow < target) {
      const end = Math.min(target, nextSt);
      segment(simNow, end);
      simNow = end;
      if (end === nextSt) {
        emitStatus(end);
        nextSt += stPeriodS;
      }
    }
  }

  function sync(): void {
    advanceTo((o.nowMs() - wall0) * (speed / 1000));
  }

  const reply = (lines: readonly string[]): void => {
    for (const l of lines) emit(l, simNow);
  };

  function setThreshold(ch: number, mv: number): void {
    if (ch === 4) thr = [mv, mv, mv, mv];
    else thr[ch] = mv;
  }

  function command(rawLine: string): void {
    const hadLf = rawLine.includes("\n");
    const text = rawLine.replace(/\n/g, "").trim();
    if (text === "") return;
    emit(text, simNow);
    if (hadLf) {
      reply([SYNTAX_ERR]);
      return;
    }
    const tok = text.split(/\s+/);
    const name = (tok[0] ?? "").toUpperCase();
    const args = tok.slice(1);
    const num = (s: string | undefined, radix: number, max: number): number | null => {
      if (s === undefined || !(radix === 16 ? /^[0-9A-Fa-f]+$/ : /^\d+$/).test(s)) return null;
      const n = parseInt(s, radix);
      return n <= max ? n : null;
    };
    const bad = (): void => reply([SYNTAX_ERR]);
    const u = Math.max(0, simNow - upStart);
    switch (name) {
      case "DS":
        if (args.length) return bad();
        return reply([formatScalers(scalers, timerAt(simNow))]);
      case "DC":
        if (args.length) return bad();
        return reply([`DC ${[0, 1, 2, 3].map((i) => `C${i}=${hex(c[i] ?? 0, 2)}`).join(" ")}`]);
      case "DT":
        if (args.length) return bad();
        return reply([`DT ${[0, 1, 2, 3].map((i) => `T${i}=${hex(t[i] ?? 0, 2)}`).join(" ")}`]);
      case "TH":
        if (args.length) return bad();
        return reply(["TH TH=23.9"]);
      case "BA":
        return reply(BA_LINES);
      case "TI":
        if (args.length) return bad();
        return reply([formatTi(u * 1000)]);
      case "DG":
        if (args.length) return bad();
        return reply(
          formatDg({
            stamp: stampAt(simNow),
            valid: gpsValid,
            sats,
            fpgaTime: timerAt(simNow),
            fpgaFreqHz: freqAt(simNow),
          }),
        );
      case "V1":
        return reply(formatV1({ running: run, c, t, thresholdsMv: thr }));
      case "V2":
        return reply(V2_LINES);
      case "V3": {
        const m = Math.floor(u / 10);
        const cur = m % 20;
        const entries = Array.from({ length: 20 }, (_, i) => {
          if (i === cur) return null;
          const j = m - ((cur - i + 20) % 20);
          if (j < 1) return { now: 0, diff: 0 };
          const now = ticksAt(upStart + 10 * j);
          return { now: now % TWO32, diff: now - ticksAt(upStart + 10 * (j - 1)) };
        });
        return reply(formatV3(entries));
      }
      case "TL": {
        if (args.length === 0) {
          return reply([`TL ${thr.map((v, i) => `L${i}=${v}`).join(" ")}`]);
        }
        const ch = num(args[0], 10, 4);
        const mv = num(args[1], 10, 4095);
        if (args.length !== 2 || ch === null || mv === null) return bad();
        return setThreshold(ch, mv);
      }
      case "WC":
      case "WT": {
        const reg = num(args[0], 16, 3);
        const val = num(args[1], 16, 255);
        if (args.length !== 2 || reg === null || val === null) return bad();
        (name === "WC" ? c : t)[reg] = val;
        return;
      }
      case "CE":
        run = true;
        return;
      case "CD":
        run = false;
        return;
      case "RB":
        scalers = [0, 0, 0, 0, 0];
        return;
      case "SA":
        return;
      case "ST": {
        const a = num(args[0], 10, 255);
        const b = num(args[1], 10, 1440);
        if (args.length !== 2 || a === null || b === null) return bad();
        stMode = a;
        stPeriodS = b * 60;
        nextSt = b > 0 ? simNow + stPeriodS : Infinity;
        return;
      }
      default:
        return bad();
    }
  }

  function feed(text: string): void {
    for (const ch of text) {
      if (ch === "\r") {
        const line = buffer;
        buffer = "";
        command(line);
      } else buffer += ch;
    }
  }

  function powerCycle(): void {
    sync();
    upStart = simNow;
    startTicks = pcRng.nextUint32();
    lastEventTick = -1;
    run = false;
    c = [...POWER_UP.c];
    t = [...POWER_UP.t];
    thr = [...POWER_UP.thresholdsMv];
    scalers = [0, 0, 0, 0, 0];
    stMode = 0;
    stPeriodS = 0;
    nextSt = Infinity;
    buffer = "";
    const zero = formatEventLine({
      timer: 0,
      edges: [0, 0, 0, 0, 0, 0, 0, 0],
      pps: 0,
      stamp: stampFromUptime(0),
      valid: false,
      sats: 0,
      status: 0,
      delayMs: 0,
    });
    for (let i = 0; i < 3; i++) emit(zero, simNow);
  }

  function take(): Queued[] {
    sync();
    const out: Queued[] = [];
    if (commentPending) {
      commentPending = false;
      out.push({ text: SYNTHETIC_COMMENT, hostMs: wall0 });
    }
    out.push(...queue.splice(0));
    return out;
  }

  const sleep =
    o.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms))));
  const pollMs = o.pollMs ?? 10;

  async function* generate(): AsyncGenerator<SourceLine> {
    while (!closed) {
      const items = take();
      if (items.length === 0) {
        await sleep(pollMs);
        continue;
      }
      for (const it of items) {
        if (closed) return;
        yield { bytes: encoder.encode(`${it.text}\r\n`), hostReceivedAtMs: it.hostMs };
      }
    }
  }

  return {
    synthetic: true,
    [Symbol.asyncIterator]: () => generate(),
    close: () => {
      closed = true;
      return Promise.resolve();
    },
    write: (text) => {
      sync();
      feed(text);
      return Promise.resolve();
    },
    setHv: (channel, volts) => {
      if (!Number.isInteger(channel) || channel < 0 || channel > 3) {
        throw new RangeError(`channel must be 0..3, got ${channel}`);
      }
      if (!Number.isFinite(volts) || volts < 0) throw new RangeError("volts must be >= 0");
      sync();
      hv[channel] = volts;
    },
    powerCycle,
    drainLines: () => take().map((q) => q.text),
  };
}
