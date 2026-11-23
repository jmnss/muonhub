import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v2 } from "@muonhub/shared";
import { createVirtualQuarkNet, type VirtualQuarkNet } from "@muonhub/simulator";
import { QuarkNetConfigSchema, type QuarkNetConfig } from "../../config.js";
import { memoryLogger } from "../../log.js";
import { Reporter } from "../../reporter.js";
import type { AgentChunk, AgentLineSource, SourceFactory } from "../../sources/types.js";
import { createSqliteStore, openNodeSqlite } from "../../store/sqlite.js";
import { QuarkNetAgent } from "../agent.js";
import { QuarkNetStore } from "../store.js";
import { parseVoltageInput } from "./input.js";
import { asciiPlot, buildCalibration, formatPointsTable, saveCalibrationResult } from "./result.js";
import { suggestOperatingPoint, type PlateauPoint } from "./plateau.js";
import {
  createHvPlateauSession,
  measureHvPoint,
  runScalersPoint,
  runThresholdScan,
  runThresholdScanDetailed,
  type CalibrationAgent,
} from "./scan.js";

const T0 = 1_700_000_010_000;

/** A source the test drives: lines pushed by the rig, commands answered by the virtual board. */
class TestSource implements AgentLineSource {
  private queue: AgentChunk[] = [];
  private waiting: ((r: IteratorResult<AgentChunk>) => void) | null = null;
  closed = false;

  constructor(private readonly onWrite: (text: string) => Promise<void>) {}

  push(text: string, at: number): void {
    this.queue.push({ bytes: new TextEncoder().encode(`${text}\r\n`), hostReceivedAtMs: at });
    const w = this.waiting;
    if (w !== null) {
      this.waiting = null;
      w({ done: false, value: this.queue.shift() as AgentChunk });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentChunk> {
    return {
      next: () => {
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        const c = this.queue.shift();
        if (c !== undefined) return Promise.resolve({ done: false, value: c });
        return new Promise((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }

  write(text: string): Promise<void> {
    return this.onWrite(text);
  }

  close(): Promise<void> {
    this.closed = true;
    const w = this.waiting;
    this.waiting = null;
    w?.({ done: true, value: undefined });
    return Promise.resolve();
  }
}

const LEOPARD: QuarkNetConfig = QuarkNetConfigSchema.parse({
  activeChannels: [0, 1],
  fold: 2,
  gateTicks: 12,
  thresholdsMv: { "0": 300, "1": 400 },
});

interface Rig {
  agent: QuarkNetAgent;
  board: VirtualQuarkNet;
  qn: QuarkNetStore;
  writes: string[];
  now: () => number;
  run(ms: number, step?: number): Promise<void>;
  /** Advances simulated time until the promise settles, then returns its value. */
  drive<T>(p: Promise<T>, maxMs?: number, step?: number): Promise<T>;
  stop(): Promise<void>;
}

async function makeRig(o: { seed?: number; cpldHz?: number } = {}): Promise<Rig> {
  let now = T0;
  const driver = await openNodeSqlite(":memory:");
  const local = createSqliteStore(driver, () => now);
  const qn = new QuarkNetStore(driver);
  const reporter = new Reporter(memoryLogger(), () => now);
  const board = createVirtualQuarkNet({
    seed: o.seed ?? 11,
    nowMs: () => now,
    gpsValid: false,
    // fewer trigger lines per second keeps the simulated hours cheap; the curves keep their shape
    coincidencePerMin: 250,
    ...(o.cpldHz === undefined ? {} : { cpldHz: o.cpldHz }),
  });
  board.drainLines();
  const writes: string[] = [];
  const sources: TestSource[] = [];
  const pump = (src: TestSource): void => {
    for (const l of board.drainLines()) src.push(l, now);
  };
  const factory: SourceFactory = {
    description: "test board",
    baud: 115200,
    reconnect: true,
    open: () => {
      const src: TestSource = new TestSource(async (text) => {
        writes.push(text.replace(/\r$/, ""));
        await board.write(text);
        pump(src);
      });
      sources.push(src);
      return Promise.resolve(src);
    },
  };
  const agent = new QuarkNetAgent({
    version: "test",
    deviceId: "qn-test",
    localStore: local,
    store: qn,
    reporter,
    factory,
    config: LEOPARD,
    silenceWindowMs: 6_000_000,
    now: () => now,
    commandTimeoutMs: 500,
    retryMinMs: 2000,
    retryMaxMs: 8000,
    backoffMinMs: 50,
    backoffMaxMs: 100,
  });
  const run = async (ms: number, step = 50): Promise<void> => {
    for (let t = 0; t < ms; t += step) {
      now += step;
      const src = sources[sources.length - 1];
      if (src !== undefined && !src.closed) pump(src);
      await vi.advanceTimersByTimeAsync(step);
    }
  };
  const drive = async <T>(p: Promise<T>, maxMs = 4_000_000, step = 100): Promise<T> => {
    let done = false;
    const watched = p.then(
      (v) => {
        done = true;
        return v;
      },
      (e: unknown) => {
        done = true;
        throw e;
      },
    );
    watched.catch(() => undefined);
    for (let t = 0; t < maxMs && !done; t += step) await run(step, step);
    if (!done) throw new Error("promise not settled in simulated time");
    return watched;
  };
  return {
    agent,
    board,
    qn,
    writes,
    now: () => now,
    run,
    drive,
    stop: () => drive(agent.stop(), 60_000, 50),
  };
}

async function startedRig(o: { seed?: number; cpldHz?: number } = {}): Promise<Rig> {
  const r = await makeRig(o);
  await r.agent.start();
  for (let t = 0; t < 30_000 && r.agent.status().phase !== "running"; t += 50) await r.run(50);
  expect(r.agent.status().phase).toBe("running");
  return r;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

function pt(x: number, rate: number, seconds = 120, singles0 = rate * 6): PlateauPoint {
  const n = Math.round((rate * seconds) / 60);
  const s0 = Math.round((singles0 * seconds) / 60);
  return {
    x,
    seconds,
    requestedSeconds: seconds,
    singles: [s0, 0, 0, 0],
    coincidences: n,
    ratePerMin: (n * 60) / seconds,
    sigmaPerMin: (Math.sqrt(n) * 60) / seconds,
    singlesPerMin: [(s0 * 60) / seconds, 0, 0, 0],
    singlesSigmaPerMin: [(Math.sqrt(s0) * 60) / seconds, 0, 0, 0],
    interval: { hostSeconds: seconds, method: "host time, RB to DS" },
    warnings: [],
  };
}

describe("parseVoltageInput", () => {
  const ok = (s: string, v: number): void => {
    const r = parseVoltageInput(s);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.volts).toBeCloseTo(v, 12);
  };
  it("accepts the unambiguous local styles and normalises to volts", () => {
    ok("0,85", 0.85);
    ok("850 mV", 0.85);
    ok("0.85V", 0.85);
    ok("0.85 v", 0.85);
    ok("1", 1);
    ok("  0.5 ", 0.5);
    ok("1,5 V", 1.5);
    ok("2", 2);
  });
  it.each(["abc", "", "   ", "-1", "0", "5,5,5", "1.2.3", "NaN", "Infinity", "0.85 A", "+1"])(
    "rejects %j with a reason",
    (s) => {
      const r = parseVoltageInput(s);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(10);
    },
  );
  it("rejects values outside the control range and names the expected range", () => {
    for (const s of ["2.5", "850", "5 V", "2001 mV"]) {
      const r = parseVoltageInput(s);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/0\.5.*1\.5/);
    }
  });
});

describe("suggestOperatingPoint", () => {
  const sigmoid = (x: number): number => 400 / (1 + Math.exp(-(x - 0.75) / 0.05));
  const xs = Array.from({ length: 11 }, (_, i) => 0.5 + i * 0.1);

  it("finds the plateau start on a clean sigmoid and suggests one step above it, deterministically", () => {
    const points = xs.map((x) => pt(x, sigmoid(x)));
    const a = suggestOperatingPoint(points, { metric: "coincidences" });
    const b = suggestOperatingPoint([...points].reverse(), { metric: "coincidences" });
    expect(a).not.toBeNull();
    expect(Math.abs((a?.plateauFromX ?? 0) - 0.9)).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(a?.x).toBeCloseTo((a?.plateauFromX ?? 0) + 0.1, 9);
    expect(a?.slopeUpperPerStep ?? 1).toBeLessThanOrEqual(0.05);
    expect(b?.x).toBe(a?.x);
    expect(a?.reason).toMatch(/plateau/i);
    expect(a?.reason.split(/\.\s/).length).toBeLessThanOrEqual(1 + 1);
  });

  it("finds the plateau start within one step on at least 85 % of 60 noisy seeded sigmoids", () => {
    let state = 12345;
    const uniform = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state + 0.5) / 2 ** 32;
    };
    const normal = (): number =>
      Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
    const offsets: number[] = [];
    const signed: number[] = [];
    for (let k = 0; k < 60; k++) {
      const seconds = 60;
      const points = xs.map((x) => {
        const mean = (5000 * sigmoid(x)) / 400; // counts per point
        const n = Math.max(0, Math.round(mean * (seconds / 60) + Math.sqrt(mean) * normal()));
        return pt(x, (n * 60) / seconds, seconds);
      });
      const s = suggestOperatingPoint(points, { metric: "coincidences" });
      expect(s).not.toBeNull();
      offsets.push(Math.abs((s?.plateauFromX ?? 9) - 0.9));
      signed.push((s?.plateauFromX ?? 9) - 0.9);
    }
    // statistical: nearly all within one step of the plateau start, none far off
    expect(offsets.filter((d) => d <= 0.1 + 1e-9).length).toBeGreaterThanOrEqual(51);
    // the rare late start is still on the plateau, never before it
    expect(Math.max(...offsets)).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(Math.min(...signed)).toBeGreaterThanOrEqual(-0.1 - 1e-9);
  });

  it("returns null without a plateau", () => {
    const rising = xs.map((x) => pt(x, 100 + 800 * (x - 0.5)));
    expect(suggestOperatingPoint(rising, { metric: "coincidences" })).toBeNull();
    expect(suggestOperatingPoint(rising.slice(0, 2), { metric: "coincidences" })).toBeNull();
    expect(suggestOperatingPoint([], { metric: "coincidences" })).toBeNull();
    const zeros = xs.map((x) => pt(x, 0));
    expect(suggestOperatingPoint(zeros, { metric: "coincidences" })).toBeNull();
  });

  // Lab board, 2026-11-23: channel 1 against reference channel 0, 2-minute points. The
  // coincidence rate rises by about 48 % across the whole scan; a short flat stretch near
  // 0.73-0.76 V must not be reported as the plateau.
  const labCh1: [number, number, number][] = [
    // [V, coincidences, seconds]
    [0.698, 1199, 117.868],
    [0.725, 1298, 117.261],
    [0.735, 1349, 117.61],
    [0.74, 1353, 117.536],
    [0.75, 1339, 117.911],
    [0.759, 1370, 117.994],
    [0.773, 1443, 117.789],
    [0.784, 1475, 117.615],
    [0.797, 1527, 117.564],
    [0.802, 1584, 118.195],
    [0.818, 1594, 117.633],
    [0.83, 1627, 117.793],
    [0.843, 1698, 117.66],
    [0.849, 1728, 118.42],
    [0.873, 1713, 117.808],
    [0.88, 1780, 118.141],
  ];
  const labPoints = labCh1.map(([x, n, sec]) => pt(x, (n * 60) / sec, sec));

  it("finds no plateau on the lab Ch1 scan, whatever point it stops at", () => {
    for (const n of [6, 8, 10, 13, 15, 16]) {
      expect(suggestOperatingPoint(labPoints.slice(0, n), { metric: "coincidences" })).toBeNull();
    }
    // the full scan in any order, also without the last point
    expect(
      suggestOperatingPoint([...labPoints].reverse().slice(1), { metric: "coincidences" }),
    ).toBeNull();
  });

  it("almost never finds a plateau on a straight rise like the lab's (200 seeded Poisson scans)", () => {
    let state = 777;
    const uniform = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state + 0.5) / 2 ** 32;
    };
    const normal = (): number =>
      Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
    let found = 0;
    for (let k = 0; k < 200; k++) {
      const points = labCh1.map(([x, , sec]) => {
        const mean = ((610 + 1619 * (x - 0.698)) * sec) / 60; // counts, the lab's fitted line
        const n = Math.max(0, Math.round(mean + Math.sqrt(mean) * normal()));
        return pt(x, (n * 60) / sec, sec);
      });
      if (suggestOperatingPoint(points, { metric: "coincidences" }) !== null) found++;
    }
    expect(found).toBeLessThanOrEqual(4); // at most 2 %
  });

  it("needs at least 0.2 V of flat curve", () => {
    const narrow = [0.8, 0.85, 0.9, 0.95].map((x) => pt(x, 400, 120));
    expect(suggestOperatingPoint(narrow, { metric: "coincidences" })).toBeNull();
    const wide = [0.8, 0.85, 0.9, 0.95, 1.0].map((x) => pt(x, 400, 120));
    expect(suggestOperatingPoint(wide, { metric: "coincidences" })?.plateauFromX).toBe(0.8);
  });

  it("flags the noise region where singles rise faster than coincidences", () => {
    const points = xs.map((x) => {
      const p = pt(x, sigmoid(x), 120, 1000);
      const boost = x > 1.15 ? 1 + 6 * (x - 1.15) : 1;
      const s0 = Math.round(1000 * 2 * boost);
      return { ...p, singles: [s0, 0, 0, 0], singlesPerMin: [s0 / 2, 0, 0, 0] };
    });
    const s = suggestOperatingPoint(points, { metric: "coincidences", channel: 0 });
    expect(s?.noiseFromX).not.toBeNull();
    expect(s?.noiseFromX ?? 0).toBeGreaterThan(1.15);
    expect(s?.reason).toMatch(/noise/i);
    const clean = suggestOperatingPoint(
      xs.map((x) => pt(x, sigmoid(x), 120, 1000)),
      { metric: "coincidences", channel: 0 },
    );
    expect(clean?.noiseFromX).toBeNull();
  });
});

describe("buildCalibration and formatting", () => {
  const base = {
    deviceId: "qn-test",
    version: 1,
    authorUid: "abc123",
    createdAt: T0,
  };
  it("produces a v2.CalibrationSchema-valid record", () => {
    const cal = buildCalibration({
      ...base,
      choices: [
        { kind: "threshold", channel: 0, value: 300, origin: "manual" },
        { kind: "hv", channel: 1, value: 0.9, origin: "suggested", uncertainty: 0.05 },
      ],
    });
    expect(v2.CalibrationSchema.safeParse(cal).success).toBe(true);
    expect(cal.parameters["thresholdCh0Mv"]).toMatchObject({
      value: 300,
      unit: "mV",
      origin: "manual",
    });
    expect(cal.parameters["hvCh1V"]).toMatchObject({
      value: 0.9,
      unit: "V",
      origin: "suggested",
      uncertainty: 0.05,
      locked: false,
    });
    expect(cal.validFrom).toBe(T0);
  });
  it("rejects empty or duplicate choices and bad values", () => {
    expect(() => buildCalibration({ ...base, choices: [] })).toThrow();
    const c = { kind: "hv", channel: 0, value: 0.9, origin: "manual" } as const;
    expect(() => buildCalibration({ ...base, choices: [c, c] })).toThrow(/duplicate/i);
    expect(() => buildCalibration({ ...base, choices: [{ ...c, value: Number.NaN }] })).toThrow();
  });
  it("is saved with the plateau data and read back", async () => {
    const driver = await openNodeSqlite(":memory:");
    const qn = new QuarkNetStore(driver);
    const cal = buildCalibration({
      ...base,
      choices: [{ kind: "hv", channel: 0, value: 0.9, origin: "suggested" }],
    });
    const points = [pt(0.9, 400)];
    saveCalibrationResult(qn, cal, { kind: "hv", points, suggestion: null });
    expect(qn.latestCalibration("qn-test")?.version).toBe(1);
    expect(() =>
      saveCalibrationResult(qn, cal, { kind: "hv", points, suggestion: null }),
    ).toThrow();
  });
  it("formats a table and a plot with one marker per point", () => {
    const points = [0.5, 0.7, 0.9, 1.1].map((x) => pt(x, x * 400));
    const table = formatPointsTable(points);
    expect(table.split("\n")).toHaveLength(points.length + 1);
    expect(table).toMatch(/±/);
    const plot = asciiPlot(points);
    expect(plot.split("").filter((c) => c === "*")).toHaveLength(points.length);
    expect(asciiPlot([])).toMatch(/no points/i);
  });
});

describe("threshold scan against the virtual board", () => {
  it("restores the previous configuration when the switch into calibration fails", async () => {
    const r = await startedRig();
    const before = r.agent.status().session;
    const calls: string[] = [];
    let first = true;
    const flaky: CalibrationAgent = {
      controller: r.agent.controller,
      store: r.agent.store,
      status: () => r.agent.status(),
      onEvent: (f) => r.agent.onEvent(f),
      reconfigure: (cfg, purpose) => {
        calls.push(purpose);
        if (first) {
          first = false;
          return Promise.reject(new Error("TL read-back timed out"));
        }
        return r.agent.reconfigure(cfg, purpose);
      },
    };
    const scan = await r
      .drive(
        runThresholdScanDetailed(flaky, {
          channel: 0,
          fromMv: 100,
          toMv: 200,
          stepMv: 100,
          seconds: 10,
          onPoint: () => undefined,
          signal: new AbortController().signal,
        }),
      )
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(scan?.message).toMatch(/could not switch.*restored/);
    expect(calls).toEqual(["calibration", before?.purpose]);
    first = true;
    const one = await r.drive(runScalersPoint(flaky, { seconds: 10 })).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(one?.message).toMatch(/could not switch.*restored/);
    expect(calls).toEqual(["calibration", before?.purpose, "calibration", before?.purpose]);
    expect(r.agent.status().session?.purpose).toBe(before?.purpose);
    await r.stop();
  }, 120_000);

  it("returns falling singles, runs as a calibration session and restores the thresholds", async () => {
    const r = await startedRig();
    const seen: PlateauPoint[] = [];
    const purposes: (string | undefined)[] = [];
    const ctrl = new AbortController();
    const p = runThresholdScan(r.agent, {
      channel: 0,
      fromMv: 100,
      toMv: 500,
      stepMv: 100,
      seconds: 30,
      onPoint: (pnt) => {
        seen.push(pnt);
        purposes.push(r.agent.status().session?.purpose);
      },
      signal: ctrl.signal,
    });
    const points = await r.drive(p);
    expect(points.map((q) => q.x)).toEqual([100, 200, 300, 400, 500]);
    expect(seen).toHaveLength(5);
    expect(purposes.every((x) => x === "calibration")).toBe(true);
    const s0 = points.map((q) => q.singlesPerMin[0] ?? 0);
    for (let i = 1; i < s0.length; i++) expect(s0[i]).toBeLessThan(s0[i - 1] ?? 0);
    for (const q of points) {
      expect(q.accidentalPerMin).toBeGreaterThanOrEqual(0);
      expect(q.interval.hostSeconds).toBeGreaterThanOrEqual(30);
      expect(q.interval.hostSeconds).toBeLessThan(32);
      expect(q.sigmaPerMin).toBeCloseTo((Math.sqrt(q.coincidences) * 60) / q.seconds, 9);
    }
    expect(r.writes).toContain("TL 0 100");
    expect(r.writes).toContain("RB");
    // restored: a new science session with the original thresholds, and the calibration one ended
    const st = r.agent.status();
    expect(st.session?.purpose).toBe("science");
    expect(st.session?.config.thresholdsMv["0"]).toBe(300);
    expect(st.session?.config.thresholdsMv["1"]).toBe(400);
    expect(r.writes.filter((w) => w === "TL 0 300").length).toBeGreaterThanOrEqual(2);
    await r.stop();
  }, 90_000);

  it("restores and stops on abort, returning the points taken so far", async () => {
    const r = await startedRig();
    const ctrl = new AbortController();
    const got: PlateauPoint[] = [];
    const p = runThresholdScan(r.agent, {
      channel: 0,
      fromMv: 100,
      toMv: 600,
      stepMv: 100,
      seconds: 30,
      onPoint: (q) => {
        got.push(q);
        if (got.length === 2) ctrl.abort();
      },
      signal: ctrl.signal,
    });
    const points = await r.drive(p);
    expect(points).toHaveLength(2);
    expect(r.agent.status().session?.purpose).toBe("science");
    expect(r.agent.status().session?.config.thresholdsMv["0"]).toBe(300);
    await r.stop();
  }, 90_000);

  it("rejects a non-finite duration before touching the board", async () => {
    const r = await startedRig();
    const before = r.writes.length;
    await expect(
      runThresholdScan(r.agent, {
        channel: 0,
        fromMv: 100,
        toMv: 200,
        stepMv: 100,
        seconds: Number.POSITIVE_INFINITY,
        onPoint: () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(RangeError);
    expect(r.writes.length).toBe(before);
    await r.stop();
  });

  it("rejects an invalid range before touching the board", async () => {
    const r = await startedRig();
    const before = r.writes.length;
    await expect(
      runThresholdScan(r.agent, {
        channel: 0,
        fromMv: 500,
        toMv: 100,
        stepMv: 100,
        seconds: 30,
        onPoint: () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(RangeError);
    expect(r.writes.length).toBe(before);
    await r.stop();
  });
});

describe("high-voltage plateau against the virtual board", () => {
  async function sweep(seed: number): Promise<{ x: number | null; points: PlateauPoint[] }> {
    const r = await startedRig({ seed });
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 60,
    });
    for (let i = 0; i <= 10; i++) {
      const v = Math.round((0.5 + i * 0.1) * 10) / 10;
      r.board.setHv(0, v); // the human turns the potentiometer and reads the multimeter
      const out = await r.drive(session.measure(String(v).replace(".", ",")), 4_000_000, 250);
      expect(out.ok).toBe(true);
    }
    const s = session.suggestion();
    await r.drive(session.stop());
    expect(r.agent.status().session?.purpose).toBe("science");
    await r.stop();
    return { x: s?.x ?? null, points: [...session.points] };
  }

  it("suggests one step above the plateau start, the same x on every seeded run", async () => {
    const a = await sweep(5);
    const a2 = await sweep(5);
    const b = await sweep(23);
    expect(a.x).not.toBeNull();
    expect(a2.x).toBe(a.x);
    // logistic mid 0.75 V, width 0.05 V: 95 % efficiency at 0.9 V, so the plateau starts near
    // 0.9 V and the suggestion is one 0.1 V step above it
    expect(Math.abs((a.x ?? 0) - 1.0)).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(Math.abs((b.x ?? 0) - 1.0)).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(a.points).toHaveLength(11);
    expect(a.points[0]?.x).toBeCloseTo(0.5, 9);
    // singles of the channel under test rise with the voltage
    expect(a.points[10]?.singlesPerMin[0] ?? 0).toBeGreaterThan(a.points[0]?.singlesPerMin[0] ?? 0);
  }, 300_000);

  it("rejects a mistyped voltage without measuring, and can be resumed with earlier points", async () => {
    const r = await startedRig();
    const earlier = [pt(0.8, 300)];
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 20,
      points: earlier,
    });
    const before = r.writes.length;
    const bad = await session.measure("abc");
    expect(bad.ok).toBe(false);
    expect(r.writes.length).toBe(before);
    const good = await r.drive(session.measure(0.85), 400_000, 100);
    expect(good).toMatchObject({ ok: true });
    expect(session.points.map((p) => p.x)).toEqual([0.8, 0.85]);
    await r.drive(session.stop());
    // resumed after a stop: measure again begins a new calibration session
    const again = await r.drive(session.measure("0,9"), 400_000, 100);
    expect(again.ok).toBe(true);
    expect(session.points).toHaveLength(3);
    await r.drive(session.stop());
    await r.stop();
  }, 120_000);

  it("a power cycle during a point discards it and never plots it", async () => {
    const r = await startedRig();
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 60,
    });
    const p = session.measure(0.85);
    await r.run(20_000, 100);
    r.board.powerCycle();
    const out = await r.drive(p, 400_000, 100);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toMatch(/reset|session|reconnect|discard/i);
    expect(session.points).toHaveLength(0);
    await r.drive(session.stop(), 120_000, 100);
    await r.stop();
  }, 120_000);
});

describe("interval measurement", () => {
  it("uses the board's CPLD time (S5) and cross-checks it with host time", async () => {
    const r = await startedRig();
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 60,
    });
    const out = await r.drive(session.measure(0.85), 400_000, 100);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const { interval } = out.point;
    expect(interval.method).toMatch(/CPLD/);
    expect(interval.source).toBe("cpld");
    expect(interval.hostSeconds).toBeGreaterThanOrEqual(60);
    expect(interval.hostSeconds).toBeLessThan(62);
    expect(interval.cpldSeconds).toBeDefined();
    expect(
      Math.abs((interval.cpldSeconds ?? 0) - interval.hostSeconds) / interval.hostSeconds,
    ).toBeLessThan(0.01);
    expect(out.point.warnings).toEqual([]);
    // the board's time between the DS replies plus the short host-timed RB -> first DS part
    expect(out.point.seconds).toBeCloseTo(
      (interval.cpldSeconds ?? 0) + (interval.leadSeconds ?? NaN),
      9,
    );
    expect(out.point.ratePerMin).toBeCloseTo((out.point.coincidences * 60) / out.point.seconds, 9);
    await r.drive(session.stop());
    await r.stop();
  }, 120_000);

  it("warns but keeps the board's time when it disagrees with host time by more than 1 %", async () => {
    const r = await startedRig({ cpldHz: 25.5e6 }); // board clock 2 % fast
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 60,
    });
    const out = await r.drive(session.measure(0.85), 400_000, 100);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.point.warnings.join(" ")).toMatch(/CPLD/);
    expect(out.point.interval.source).toBe("cpld");
    expect(out.point.seconds).not.toBe(out.point.interval.hostSeconds);
    await r.drive(session.stop());
    await r.stop();
  }, 120_000);

  it("falls back to host time, with a warning, for a point longer than the CPLD wrap", async () => {
    const r = await startedRig();
    const session = createHvPlateauSession(r.agent, {
      channel: 0,
      referenceChannel: 1,
      seconds: 180,
    });
    const out = await r.drive(session.measure(0.85), 600_000, 100);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.point.interval.source).toBe("host");
    expect(out.point.interval.method).toMatch(/host/i);
    expect(out.point.seconds).toBe(out.point.interval.hostSeconds);
    expect(out.point.warnings.join(" ")).toMatch(/wraps/);
    await r.drive(session.stop());
    await r.stop();
  }, 120_000);

  it("measureHvPoint refuses to run outside a session that enables both channels", async () => {
    const r = await startedRig(); // science session, channels 0 and 1 enabled
    const p = await r.drive(
      measureHvPoint(r.agent, {
        channel: 2,
        referenceChannel: 1,
        volts: 0.8,
        seconds: 10,
        signal: new AbortController().signal,
      }).then(
        (x) => x,
        (e: unknown) => e,
      ),
    );
    expect(p).toBeInstanceOf(Error);
    await r.stop();
  });
});
