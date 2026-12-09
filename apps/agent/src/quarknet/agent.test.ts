import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVirtualQuarkNet, type VirtualQuarkNet } from "@muonhub/simulator";
import { QuarkNetConfigSchema, type QuarkNetConfig } from "../config.js";
import { memoryLogger } from "../log.js";
import { Reporter } from "../reporter.js";
import type { AgentChunk, AgentLineSource, SourceFactory } from "../sources/types.js";
import { createSqliteStore, openNodeSqlite } from "../store/sqlite.js";
import {
  RAW_FLAG_MANUAL,
  RAW_FLAG_OUTGOING,
  RAW_FLAG_WRITE_FAILED,
  type LocalStore,
} from "../store/types.js";
import type { DiskProbe } from "../disk.js";
import { QuarkNetAgent } from "./agent.js";
import { QuarkNetStore } from "./store.js";
import { QUARKNET_6000 } from "./device-type.js";

const T0 = 1_700_000_010_000; // 30 s into a minute

/** A source the test drives: lines pushed by the rig, commands answered by the virtual board. */
class TestSource implements AgentLineSource {
  private queue: AgentChunk[] = [];
  private waiting: ((r: IteratorResult<AgentChunk>) => void) | null = null;
  private failure: Error | null = null;
  closed = false;
  readonly writes: string[] = [];

  constructor(private readonly onWrite: (text: string) => Promise<void>) {}

  push(text: string, at: number): void {
    this.queue.push({ bytes: new TextEncoder().encode(`${text}\r\n`), hostReceivedAtMs: at });
    this.wake();
  }

  fail(message: string): void {
    this.failure = new Error(message);
    this.wake();
  }

  private wake(): void {
    const w = this.waiting;
    if (w === null) return;
    if (this.failure !== null) {
      this.waiting = null;
      w({ done: true, value: undefined });
    } else if (this.queue.length > 0) {
      this.waiting = null;
      w({ done: false, value: this.queue.shift() as AgentChunk });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentChunk> {
    return {
      next: () => {
        if (this.failure !== null) return Promise.reject(this.failure);
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        const c = this.queue.shift();
        if (c !== undefined) return Promise.resolve({ done: false, value: c });
        return new Promise((resolve, reject) => {
          this.waiting = (r) => {
            if (this.failure !== null) reject(this.failure);
            else resolve(r);
          };
        });
      },
    };
  }

  write(text: string): Promise<void> {
    this.writes.push(text);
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

interface Rig {
  agent: QuarkNetAgent;
  board: VirtualQuarkNet;
  local: LocalStore;
  qn: QuarkNetStore;
  reporter: Reporter;
  writes: string[];
  sources: TestSource[];
  /** Commands the board silently ignores (no echo, no reply, no effect). */
  drop: Set<string>;
  /** Commands the board echoes but does not apply. */
  ignore: Set<string>;
  /** Commands whose serial write fails (the port rejects). */
  failWrite: Set<string>;
  /** While true the board's output never reaches the agent (a silent board). */
  mute: { on: boolean };
  /** Return false to drop a line the board sent (lost on the wire). */
  filter: { fn: ((text: string) => boolean) | null };
  /** Free bytes the disk probe reports. */
  disk: { free: number; unreadable: { path: string; error: string }[] };
  now: () => number;
  /** Stops the agent while simulated time keeps running (the end queries need the clock). */
  stop(): Promise<void>;
  run(ms: number, step?: number): Promise<void>;
  until(pred: () => boolean, maxMs?: number, step?: number): Promise<void>;
}

const LEOPARD: QuarkNetConfig = QuarkNetConfigSchema.parse({
  activeChannels: [0, 1],
  fold: 2,
  gateTicks: 12,
  thresholdsMv: { "0": 300, "1": 400 },
});

async function makeRig(
  o: {
    config?: QuarkNetConfig;
    gpsValid?: boolean;
    retryMinMs?: number;
    t0?: number;
    /** Board UTC minus host time at creation (ms): negative means the host is ahead of GPS. */
    gpsSkewMs?: number;
    /** Board trigger rate per minute (default: the board's own). */
    coincidencePerMin?: number;
    withDisk?: boolean;
  } = {},
): Promise<Rig> {
  let now = o.t0 ?? T0;
  const driver = await openNodeSqlite(":memory:");
  const local = createSqliteStore(driver, () => now);
  const qn = new QuarkNetStore(driver);
  const reporter = new Reporter(memoryLogger(), () => now);
  const board = createVirtualQuarkNet({
    seed: 11,
    nowMs: () => now + (o.gpsSkewMs ?? 0),
    gpsValid: o.gpsValid ?? false,
    ...(o.coincidencePerMin === undefined ? {} : { coincidencePerMin: o.coincidencePerMin }),
  });
  board.drainLines();
  const writes: string[] = [];
  const sources: TestSource[] = [];
  const drop = new Set<string>();
  const ignore = new Set<string>();
  const failWrite = new Set<string>();
  const mute = { on: false };
  const filter: { fn: ((text: string) => boolean) | null } = { fn: null };
  const disk = { free: 10_000_000_000, unreadable: [] as { path: string; error: string }[] };
  const pump = (src: TestSource): void => {
    for (const l of board.drainLines()) {
      if (mute.on || (filter.fn !== null && !filter.fn(l))) continue;
      src.push(l, now);
    }
  };
  const factory: SourceFactory = {
    description: "test board",
    baud: 115200,
    reconnect: true,
    open: () => {
      const src: TestSource = new TestSource(async (text) => {
        writes.push(text);
        const cmd = text.replace(/\r$/, "");
        if (failWrite.has(cmd)) throw new Error("port write failed");
        if (ignore.has(cmd))
          src.push(cmd, now); // echoed but without effect
        else if (!drop.has(cmd)) await board.write(text);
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
    config: o.config ?? LEOPARD,
    silenceWindowMs: 600_000,
    now: () => now,
    commandTimeoutMs: 500,
    retryMinMs: o.retryMinMs ?? 2000,
    retryMaxMs: 8000,
    backoffMinMs: 50,
    backoffMaxMs: 100,
    ...(o.withDisk === true
      ? {
          diskProbe: {
            freeBytes: () => Promise.resolve(disk.free),
            unreadable: () => disk.unreadable,
          } satisfies DiskProbe,
          disk: { lowBytes: 2_000_000_000, floorBytes: 500_000_000 },
          diskIntervalMs: 1000,
        }
      : {}),
  });
  const run = async (ms: number, step = 50): Promise<void> => {
    for (let t = 0; t < ms; t += step) {
      now += step;
      const src = sources[sources.length - 1];
      if (src !== undefined && !src.closed) pump(src);
      await vi.advanceTimersByTimeAsync(step);
    }
  };
  const until = async (pred: () => boolean, maxMs = 30_000, step = 50): Promise<void> => {
    for (let t = 0; t < maxMs && !pred(); t += step) await run(step, step);
    if (!pred()) throw new Error("condition not reached in simulated time");
  };
  const stop = async (): Promise<void> => {
    let done = false;
    const p = agent.stop().then(() => {
      done = true;
    });
    await until(() => done, 60_000);
    await p;
  };
  return {
    agent,
    board,
    local,
    qn,
    reporter,
    writes,
    sources,
    drop,
    ignore,
    failWrite,
    mute,
    filter,
    disk,
    now: () => now,
    run,
    until,
    stop,
  };
}

const running = (r: Rig) => () => r.agent.status().phase === "running";
const wire = (writes: string[]): string[] => writes.map((w) => w.replace(/\r$/, ""));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("QuarkNetAgent start sequence", () => {
  it("sends exactly the FR1 sequence in order, then reads back and enables counting", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    expect(wire(r.writes)).toEqual([
      "CD",
      "DG",
      "DC",
      "DT",
      "DS",
      "BA",
      "TH",
      "TI",
      "V1",
      "TL",
      "TL 0 300",
      "TL 1 400",
      "WC 00 13",
      "WC 02 0C",
      "WC 03 00",
      "ST 3 1",
      "DC",
      "TL",
      "CE",
    ]);
    const s = r.agent.status();
    expect(s.session?.purpose).toBe("science");
    expect(s.session?.config).toMatchObject({
      activeChannels: [0, 1],
      fold: 2,
      gateTicks: 12,
      origin: "manual",
      statusIntervalMin: 1,
    });
    expect(s.session?.config.thresholdsMv["0"]).toBe(300);
    expect(s.session?.config.thresholdsMv["1"]).toBe(400);
    expect(s.lastError).toBeNull();
    const row = r.qn.getSession(s.session?.id ?? "");
    expect(row?.config).toEqual(s.session?.config);
    await r.stop();
  });

  it("with no configured parameters the session config is the board's read-back (origin default)", async () => {
    const r = await makeRig({ config: QuarkNetConfigSchema.parse({}) });
    await r.agent.start();
    await r.until(running(r));
    const cfg = r.agent.status().session?.config;
    expect(cfg).toMatchObject({
      activeChannels: [0, 1, 2],
      fold: 2,
      gateTicks: 10,
      origin: "default",
    });
    expect(cfg?.thresholdsMv).toEqual({ "0": 650, "1": 925, "2": 925, "3": 20 });
    // the board's own values are re-sent so a power cycle is never a silent change
    expect(wire(r.writes)).toContain("WC 00 17");
    await r.stop();
  });

  it("start sequence failure is visible: no CE, lastError set, event logged, retry with backoff", async () => {
    const r = await makeRig();
    r.drop.add("DC");
    await r.agent.start();
    await r.until(() => r.agent.status().lastError !== null);
    const err = r.agent.status().lastError;
    expect(err?.code).toBe("quarknet-start-failed");
    expect(err?.message).toContain("DC");
    expect(r.agent.status().phase).toBe("error");
    expect(wire(r.writes)).not.toContain("CE");
    expect(wire(r.writes)).not.toContain("TL 0 300");
    expect(r.local.recentEvents(20).some((e) => e.code === "quarknet-start-failed")).toBe(true);
    expect(r.reporter.has("quarknet-start-failed")).toBe(true);
    // no tight loop: nothing is re-sent for a while ...
    const cds = (): number => wire(r.writes).filter((w) => w === "CD").length;
    const before = cds();
    await r.run(1000);
    expect(cds()).toBe(before);
    // ... then it retries on its own, and recovers once the board answers again
    r.drop.clear();
    await r.until(running(r), 60_000);
    expect(cds()).toBeGreaterThan(before);
    expect(wire(r.writes).filter((w) => w === "CE")).toHaveLength(1);
    expect(r.agent.status().lastError).toBeNull();
    expect(r.reporter.has("quarknet-start-failed")).toBe(false);
    await r.stop();
  });

  it("a read-back that disagrees with what was sent is an error and no science session starts", async () => {
    const r = await makeRig();
    r.ignore.add("WC 00 13"); // the board echoes but never applies the coincidence setting
    await r.agent.start();
    await r.until(() => r.agent.status().lastError !== null);
    const err = r.agent.status().lastError;
    expect(err?.code).toBe("quarknet-config-mismatch");
    expect(err?.message).toContain("C0");
    expect(wire(r.writes)).not.toContain("CE");
    expect(r.agent.status().session).toBeNull();
    expect(r.local.recentEvents(20).some((e) => e.code === "quarknet-config-mismatch")).toBe(true);
    await r.stop();
  });
});

describe("QuarkNetAgent raw layer and derived rows", () => {
  it("stores every line in both directions; outgoing commands are flagged", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(3000);
    const rows = r.local.rawLinesBetween(0, Number.MAX_SAFE_INTEGER, 100_000);
    const out = rows.filter((x) => (x.flags & RAW_FLAG_OUTGOING) !== 0);
    expect(out.map((x) => x.text)).toEqual(wire(r.writes));
    expect(out.every((x) => (x.flags & RAW_FLAG_MANUAL) === 0)).toBe(true);
    const incoming = rows.filter((x) => (x.flags & RAW_FLAG_OUTGOING) === 0);
    expect(incoming.some((x) => x.text.startsWith("DC C0="))).toBe(true);
    expect(incoming.some((x) => /^[0-9A-F]{8} [0-9A-F]{2} /.test(x.text))).toBe(true);
    // a command is stored before its echo comes back
    const iCe = rows.findIndex((x) => x.text === "CE" && (x.flags & RAW_FLAG_OUTGOING) !== 0);
    expect(iCe).toBeGreaterThan(0);
    expect(rows.every((x) => x.deviceId === "qn-test")).toBe(true);
    await r.stop();
  });

  it("a scaler row after RB starts at the RB, not at the previous display", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.until(() => r.qn.scalerIntervals(sid).length >= 2, 400_000, 250);
    const before = r.qn.scalerIntervals(sid).length;
    const lastEnd = (r.qn.scalerIntervals(sid)[before - 1] as { endMs: number }).endMs;
    await r.run(20_000, 250);
    const p = r.agent.controller.send("RB");
    await r.run(1000, 50);
    await p;
    const rbAt = r.now() - 1000;
    await r.until(() => r.qn.scalerIntervals(sid).length > before, 400_000, 250);
    const next = r.qn.scalerIntervals(sid)[before] as { startMs: number; resetBefore: boolean };
    expect(next.startMs).toBeGreaterThan(lastEnd);
    expect(next.startMs).toBeGreaterThanOrEqual(rbAt - 50);
    expect(next.startMs).toBeLessThanOrEqual(rbAt + 1000);
    expect(next.resetBefore).toBe(true);
    await r.stop();
  }, 120_000);

  it("stores triggers, scaler intervals and complete minutes; partial minutes are discarded", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(200_000, 250);
    await r.stop();
    const triggers = r.qn.triggersBetween(sid, 0, Number.MAX_SAFE_INTEGER);
    expect(triggers.length).toBeGreaterThan(500);
    expect(triggers.every((t) => t.gpsMs === null)).toBe(true); // the board has no GPS lock
    expect(new Set(triggers.map((t) => t.seq)).size).toBe(triggers.length);

    const intervals = r.qn.scalerIntervals(sid);
    expect(intervals.length).toBeGreaterThanOrEqual(3);
    for (const i of intervals) expect(i.endMs).toBeGreaterThan(i.startMs);
    expect(intervals.every((i) => i.source === "ST")).toBe(true);
    // the first row after the start is a running total; later rows follow a reset
    expect(intervals[0]?.resetBefore).toBe(false);
    expect(intervals.slice(1).every((i) => i.resetBefore)).toBe(true);
    const second = intervals[1] as (typeof intervals)[number];
    const first = intervals[0] as (typeof intervals)[number];
    expect(second.startMs).toBe(first.endMs);

    const minutes = r.qn.minutes("qn-test", 0, Number.MAX_SAFE_INTEGER);
    expect(minutes.length).toBeGreaterThanOrEqual(2);
    for (const m of minutes) {
      expect(m.ts % 60_000).toBe(0);
      expect(m.timing).toBe("partial"); // untimed: no GPS
      expect(m.untimed).toBe(m.coincidences);
      expect(m.coincidences).toBe(r.qn.triggersBetween(sid, m.ts, m.ts + 60_000).length);
      expect(m.pressureMbar).toBeGreaterThan(984);
      expect(m.pressureMbar).toBeLessThan(987);
    }
    // the first partial minute is not stored, and it is counted
    expect(minutes[0]?.ts).toBeGreaterThan(T0);
    expect(r.agent.status().discardedMinutes).toBeGreaterThanOrEqual(1);
    expect(r.agent.status().lastMinute?.ts).toBe(minutes[minutes.length - 1]?.ts);
  }, 60_000);

  it("a valid GPS gives triggers an absolute time and the status shows the lock", async () => {
    const r = await makeRig({ gpsValid: true });
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(150_000, 250);
    const s = r.agent.status();
    expect(s.gps).toEqual({ valid: true, satellites: 5 });
    expect(s.clock.hz).toBeGreaterThan(24_900_000);
    expect(s.clock.hz).toBeLessThan(25_100_000);
    const triggers = r.qn.triggersBetween(sid, 0, Number.MAX_SAFE_INTEGER);
    const timed = triggers.filter((t) => t.gpsMs !== null);
    expect(timed.length).toBeGreaterThan(triggers.length * 0.9);
    const m = r.qn.minutes("qn-test", 0, Number.MAX_SAFE_INTEGER);
    expect(m.length).toBeGreaterThanOrEqual(1);
    expect(m.some((x) => x.timing === "full")).toBe(true);
    await r.stop();
  }, 60_000);

  it("no GPS lock: recording continues and the status says why triggers are untimed", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(20_000, 250);
    const s = r.agent.status();
    expect(s.gps.valid).toBe(false);
    expect(s.timing.untimedTriggers).toBeGreaterThan(0);
    expect(s.timing.timedTriggers).toBe(0);
    expect(s.timing.reason).toMatch(/GPS/);
    await r.stop();
  });

  it("live readings: onScalers delivers each interval with rates per minute and sqrt(N)", async () => {
    const r = await makeRig();
    const got: Array<{ s4: number; rate: number | null; sigma: number | null }> = [];
    r.agent.onScalers((e) => {
      const i = e.ratesPerMin;
      got.push({ s4: e.interval.s[4], rate: i?.[4] ?? null, sigma: e.sigmaPerMin?.[4] ?? null });
    });
    await r.agent.start();
    await r.until(running(r));
    await r.run(130_000, 250);
    expect(got.length).toBeGreaterThanOrEqual(2);
    const later = got[got.length - 1];
    expect(later?.rate).not.toBeNull();
    // the interval lasts one minute (ST 3 1): the rate is the count, sqrt(N) its uncertainty
    expect(Math.abs((later?.rate ?? 0) - (later?.s4 ?? 0))).toBeLessThan((later?.s4 ?? 0) * 0.02);
    expect(Math.abs((later?.sigma ?? 0) - Math.sqrt(later?.s4 ?? 0))).toBeLessThan(2);
    expect(r.agent.status().lastScalers?.interval.resetBefore).toBe(true);
    await r.stop();
  }, 60_000);
});

describe("QuarkNetAgent sessions", () => {
  it("replug starts a new session and re-sends config", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    await r.run(5000);
    r.sources[0]?.fail("usb unplugged");
    await r.until(() => r.sources.length === 2 && running(r)(), 60_000);
    const second = r.agent.status().session?.id ?? "";
    expect(second).not.toBe(first);
    const old = r.qn.getSession(first);
    expect(old?.endedAt).toBeDefined();
    expect(old?.endReason).toMatch(/connection lost/);
    expect(wire(r.writes).filter((w) => w === "WC 00 13")).toHaveLength(2);
    expect(wire(r.writes).filter((w) => w === "CE")).toHaveLength(2);
    await r.stop();
  });

  it("a board power cycle ends the session with 'board reset', re-sends config and never makes a negative interval", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    await r.run(70_000, 250); // at least one scaler row before the reset
    r.board.powerCycle();
    await r.until(() => running(r)() && r.agent.status().session?.id !== first, 60_000);
    const second = r.agent.status().session?.id ?? "";
    expect(r.qn.getSession(first)?.endReason).toBe("board reset");
    expect(r.qn.getSession(second)?.config).toMatchObject({ activeChannels: [0, 1], fold: 2 });
    expect(wire(r.writes).filter((w) => w === "WC 00 13")).toHaveLength(2);
    // the initialising lines are not data: no trigger of the new session starts at counter 0
    await r.run(70_000, 250);
    for (const sid of [first, second]) {
      for (const i of r.qn.scalerIntervals(sid)) {
        expect(i.endMs).toBeGreaterThan(i.startMs);
        expect(i.s.every((v) => v >= 0)).toBe(true);
      }
    }
    // the board's own counter went back to power-up values: the new session is not "continued"
    expect(r.agent.status().orphanLines).toBe(0);
    await r.stop();
  }, 60_000);

  it("reconfigure ends the session and starts one with the new config and purpose", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    await r.run(3000);
    const next = {
      ...r.agent.status().session!.config,
      thresholdsMv: { "0": 500, "1": 400, "2": 925, "3": 20 },
      origin: "calibration" as const,
    };
    const done = r.agent.reconfigure(next, "calibration");
    await r.until(() => r.agent.status().session?.id !== first && running(r)(), 60_000);
    await done;
    const s = r.agent.status();
    expect(s.session?.purpose).toBe("calibration");
    expect(s.session?.config.thresholdsMv["0"]).toBe(500);
    expect(s.session?.config.origin).toBe("calibration");
    expect(r.qn.getSession(first)?.endReason).toMatch(/reconfigure/);
    expect(wire(r.writes)).toContain("TL 0 500");
    await r.stop();
  });

  it("reconfigure with an invalid configuration is rejected and leaves the session alone", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const id = r.agent.status().session?.id;
    const bad = { ...r.agent.status().session!.config, activeChannels: [0], fold: 2 };
    await expect(r.agent.reconfigure(bad, "science")).rejects.toThrow(/fold/);
    expect(r.agent.status().session?.id).toBe(id);
    await r.stop();
  });

  it("console('ST 3 5') starts a new session; the command is flagged manual", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    const p = r.agent.console("ST 3 5");
    p.catch(() => undefined);
    await r.until(() => r.agent.status().session?.id !== first && running(r)(), 60_000);
    await p;
    const s = r.agent.status();
    expect(r.qn.getSession(first)?.endReason).toMatch(/console/);
    expect(s.session?.config.origin).toBe("manual");
    expect(s.session?.config.statusIntervalMin).toBe(5);
    // the user's setting is adopted, not undone by re-sending the configured ST 3 1
    expect(wire(r.writes).filter((w) => w === "ST 3 1")).toHaveLength(1);
    const rows = r.local.rawLinesBetween(0, Number.MAX_SAFE_INTEGER, 100_000);
    const manual = rows.filter((x) => (x.flags & RAW_FLAG_MANUAL) !== 0);
    expect(manual.map((x) => x.text)).toEqual(["ST 3 5"]);
    expect((manual[0]?.flags ?? 0) & RAW_FLAG_OUTGOING).toBe(RAW_FLAG_OUTGOING);
    await r.stop();
  }, 60_000);

  it("console('DS') is a query: same session, response returned", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id;
    const p = r.agent.console("DS");
    await r.run(500);
    const res = await p;
    expect(res?.type).toBe("scalers");
    expect(r.agent.status().session?.id).toBe(first);
    const rows = r.local.rawLinesBetween(0, Number.MAX_SAFE_INTEGER, 100_000);
    expect(rows.filter((x) => (x.flags & RAW_FLAG_MANUAL) !== 0).map((x) => x.text)).toEqual([
      "DS",
    ]);
    await r.stop();
  });

  it("stop ends the session with a reason and runs the end queries first", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const id = r.agent.status().session?.id ?? "";
    const before = r.writes.length;
    const stopping = r.agent.stop();
    await r.run(8000);
    await stopping;
    expect(r.qn.getSession(id)?.endReason).toBe("agent stopped");
    expect(wire(r.writes.slice(before)).slice(0, 2)).toEqual(["DG", "DC"]);
  });
});

describe("QuarkNetAgent robustness", () => {
  it("applies a calibration's thresholds over the configured ones (origin calibration)", async () => {
    const r = await makeRig();
    r.qn.saveCalibration(
      {
        schemaVersion: 2,
        deviceId: "qn-test",
        version: 1,
        validFrom: 1000,
        parameters: {
          thresholdCh0Mv: { value: 500, unit: "mV", origin: "suggested", locked: false },
        },
        authorUid: "uid1",
        createdAt: 2000,
      },
      {},
    );
    await r.agent.start();
    await r.until(running(r));
    expect(wire(r.writes)).toContain("TL 0 500");
    expect(wire(r.writes)).toContain("TL 1 400");
    expect(r.agent.status().session?.config.origin).toBe("calibration");
    await r.stop();
  });

  it("a line that looks like an event but does not decode is counted and logged, never dropped from raw", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    r.sources[0]?.push(
      "3114D4E2 B2 00 00 ZZ 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
      r.now(),
    );
    await r.run(500);
    expect(r.agent.status().malformedLines).toBeGreaterThanOrEqual(1);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-malformed-event")).toBe(true);
    const raw = r.local.rawLinesBetween(0, Number.MAX_SAFE_INTEGER, 100_000);
    expect(raw.some((x) => x.text.includes("ZZ"))).toBe(true);
    await r.stop();
  });

  it("closes a session a previous run left open", async () => {
    const r = await makeRig();
    r.qn.insertSession({
      id: "stale",
      deviceId: "qn-test",
      startedAt: 1000,
      purpose: "science",
      config: {
        activeChannels: [0, 1],
        fold: 2,
        gateTicks: 10,
        thresholdsMv: { "0": 1, "1": 1, "2": 1, "3": 1 },
        statusIntervalMin: 1,
        origin: "default",
      },
    });
    await r.agent.start();
    expect(r.qn.getSession("stale")?.endReason).toMatch(/previous run/);
    await r.stop();
  });

  it("a command the board rejects shows in the status path and the event log", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const p = r.agent.console("QQ").then(
      () => null,
      (e: unknown) => e,
    );
    await r.until(() => r.agent.status().phase === "running" && r.sources.length === 1, 30_000);
    await r.run(3000);
    expect(String(await p)).toMatch(/QQ/);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-command-failed")).toBe(true);
    await r.stop();
  });
});

describe("device type", () => {
  it("is a local constant: 4 channels, 115200, CR commands, CRLF lines, GPS and CPLD time", () => {
    expect(QUARKNET_6000.id).toBe("quarknet-6000");
    expect(QUARKNET_6000.channels).toBe(4);
    expect(QUARKNET_6000.transport).toMatchObject({
      baud: 115200,
      commandTerminator: "\r",
      lineTerminator: "\r\n",
    });
    expect(QUARKNET_6000.timeSources).toEqual(["gps", "cpld"]);
    const names = QUARKNET_6000.fields.filter((f) => !f.unverified).map((f) => f.name);
    expect(names).toContain("triggerTicks");
    expect(QUARKNET_6000.fields.find((f) => f.name === "pressureMbar")?.unverified).toBe(true);
  });
});

// ── silent-failure review of commit 9ae0b47 ──────────────────────────────────────────────────

const MAXTS = Number.MAX_SAFE_INTEGER;
const hex8 = (n: number): string => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
/** A hand-fed event line (no GPS lock). `edge0` 0xB2 starts a trigger. */
const ev = (trigger: number, pps: number, edge0 = "B2"): string =>
  `${hex8(trigger)} ${edge0} 00 00 00 00 00 00 00 ${hex8(pps)} 001435.008 060180 V 00 0 +0042`;
const ZERO_LINE = "00000000 00 00 00 00 00 00 00 00 00000000 000000.000 010100 V 00 0 +0000";
const QUIET = { coincidencePerMin: 0 } as const;
const MIN = 60_000;

describe("silent failures: raw layer (finding 1)", () => {
  it("a failing raw store stops acquisition, derives nothing from the lost lines and says so", async () => {
    const r = await makeRig({ withDisk: true });
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(5000, 250);
    const before = r.qn.triggersBetween(sid, 0, MAXTS).length;
    expect(before).toBeGreaterThan(0);
    const spy = vi.spyOn(r.local, "appendRawLines").mockImplementation(() => {
      throw new Error("disk I/O error");
    });
    await r.run(5000, 250);
    const after = r.qn.triggersBetween(sid, 0, MAXTS).length;
    expect(after - before).toBeLessThanOrEqual(1); // only the open trigger of lines already stored
    expect(r.reporter.has("raw-store-failed")).toBe(true);
    const s = r.agent.status();
    expect(s.phase).not.toBe("running");
    expect(s.connection).toBe("stopped");
    expect(s.rawLinesLost).toBeGreaterThan(0);
    expect(s.lastError?.code).toBe("raw-store-failed");
    expect(r.qn.getSession(sid)?.endReason).toMatch(/raw store/);
    spy.mockRestore();
    // the disk probe sees the store writable again: acquisition resumes with a new session
    await r.until(() => running(r)() && r.agent.status().session?.id !== sid, 60_000);
    expect(r.reporter.has("raw-store-failed")).toBe(false);
    await r.stop();
  }, 60_000);

  it("below the disk floor acquisition stops cleanly; the status shows the disk; it resumes", async () => {
    const r = await makeRig({ withDisk: true });
    await r.agent.start();
    await r.until(running(r));
    expect(r.agent.panelStatus().disk).toEqual({ freeBytes: 10_000_000_000, level: "ok" });
    const sid = r.agent.status().session?.id ?? "";
    r.disk.free = 100_000_000;
    await r.run(3000, 250);
    expect(r.agent.panelStatus().disk).toEqual({ freeBytes: 100_000_000, level: "floor" });
    expect(r.reporter.has("storage-stopped")).toBe(true);
    expect(r.agent.status().connection).toBe("stopped");
    expect(r.qn.getSession(sid)?.endReason).toMatch(/disk/);
    r.disk.free = 10_000_000_000;
    await r.until(() => running(r)() && r.agent.status().session?.id !== sid, 60_000);
    expect(r.reporter.has("storage-stopped")).toBe(false);
    await r.stop();
  }, 60_000);

  it("a watched drive that cannot be read is a condition; recording goes on", async () => {
    const r = await makeRig({ withDisk: true });
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    r.disk.unreadable = [{ path: "/mnt/d", error: "ENOENT" }];
    await r.run(3000, 250);
    expect(r.reporter.has("disk-watch-unreadable")).toBe(true);
    expect(r.agent.status().session?.id).toBe(sid);
    expect(r.agent.panelStatus().disk.level).toBe("ok");
    r.disk.unreadable = [{ path: "/mnt/e", error: "EIO" }];
    await r.run(3000, 250);
    const c = r.agent.status().conditions.find((x) => x.code === "disk-watch-unreadable");
    expect(c?.message).toMatch(/\/mnt\/e;/);
    r.disk.unreadable = [];
    await r.run(3000, 250);
    expect(r.reporter.has("disk-watch-unreadable")).toBe(false);
    await r.stop();
  }, 60_000);

  it("a command that cannot be recorded is not written to the board", async () => {
    const r = await makeRig({ withDisk: true });
    await r.agent.start();
    await r.until(running(r));
    vi.spyOn(r.local, "appendRawLines").mockImplementation(() => {
      throw new Error("disk I/O error");
    });
    const before = r.writes.length;
    await expect(r.agent.console("DS")).rejects.toThrow(/raw store/);
    expect(r.writes.length).toBe(before);
    vi.restoreAllMocks();
    await r.stop();
  }, 60_000);
});

describe("silent failures: minutes never close on host time alone (finding 2)", () => {
  it("a board silent for 3 minutes emits no minute for that span, and the span becomes a gap", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(130_000, 500);
    expect(r.qn.minutes("qn-test", 0, MAXTS).length).toBeGreaterThanOrEqual(1);
    const muteStart = r.now();
    r.mute.on = true;
    await r.run(180_000, 1000);
    for (const m of r.qn.minutes("qn-test", 0, MAXTS)) {
      expect(m.ts + MIN).toBeLessThanOrEqual(muteStart);
    }
    r.mute.on = false;
    const resumeAt = r.now();
    await r.run(150_000, 500);
    const all = r.qn.minutes("qn-test", 0, MAXTS);
    for (const m of all) expect(m.ts + MIN > muteStart && m.ts < resumeAt).toBe(false);
    expect(all.some((m) => m.ts >= resumeAt)).toBe(true);
    expect(r.agent.status().gapMinutes).toBeGreaterThanOrEqual(2);
    await r.stop();
  }, 120_000);
});

describe("scaler intervals timed by the board's clock", () => {
  it("every periodic interval carries its length by the board, and its rates use it", async () => {
    const r = await makeRig();
    const readings: { seconds: number | undefined; rate: number | undefined; s4: number }[] = [];
    r.agent.onScalers((e) =>
      readings.push({
        seconds: e.interval.boardSeconds,
        rate: e.ratesPerMin?.[4],
        s4: e.interval.s[4],
      }),
    );
    await r.agent.start();
    await r.until(running(r));
    await r.run(5 * MIN, 500);
    const id = r.agent.status().session?.id ?? "";
    const periodic = r.qn.scalerIntervals(id).filter((i) => i.resetBefore);
    expect(periodic.length).toBeGreaterThanOrEqual(3);
    for (const i of periodic) expect(i.boardSeconds).toBe(60);
    const first = r.qn.scalerIntervals(id)[0];
    expect(first?.boardSeconds).toBeUndefined();
    const timed = readings.filter((x) => x.seconds === 60);
    expect(timed.length).toBeGreaterThanOrEqual(3);
    for (const x of timed) expect(x.rate).toBeCloseTo(x.s4, 9);
    await r.stop();
  }, 120_000);
});

describe("a DAQ fault is told from a real drop of the rate", () => {
  const between = (r: Rig, from: number, to: number) =>
    r.qn.minutes("qn-test", 0, MAXTS).filter((m) => m.ts + MIN > from && m.ts < to);

  it("a 20 s stall: the minutes it touches are not recorded, the lost events are counted", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(150_000, 200);
    // 25 s into a minute, so the stall does not reach its edges.
    await r.until(() => Math.floor((r.now() % MIN) / 1000) === 25, 70_000, 200);
    const from = r.now();
    r.mute.on = true;
    await r.run(20_000, 200);
    r.mute.on = false;
    const to = r.now();
    await r.run(180_000, 200);
    expect(between(r, from, to)).toEqual([]);
    expect(between(r, to + MIN, MAXTS).length).toBeGreaterThanOrEqual(1);
    const log = r.local.recentEvents(500).map((e) => e.code);
    expect(log).toContain("quarknet-daq-stall");
    expect(log).toContain("quarknet-events-lost");
    // The board said nothing at all: that is the connection's silence, not "no coincidences" (which
    // a slow computer would also raise, while every line is still on its way).
    expect(log).not.toContain("quarknet-no-coincidences");
    const id = r.agent.status().session?.id ?? "";
    const checked = r.qn.scalerIntervals(id).filter((i) => i.resetBefore);
    const lost = checked.filter((i) => Math.abs(i.s[4] - (i.received ?? NaN)) > 50);
    expect(lost).toHaveLength(1);
    for (const i of checked.filter((x) => x !== lost[0]))
      expect(Math.abs(i.s[4] - (i.received ?? NaN))).toBeLessThanOrEqual(3);
    await r.stop();
  }, 120_000);

  it("a real drop is recorded: every minute is kept and the hardware counter agrees", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(190_000, 200);
    const before = r.qn.minutes("qn-test", 0, MAXTS);
    r.board.setHv(1, 0.6);
    const dropAt = r.now();
    await r.run(300_000, 200);
    const after = r.qn.minutes("qn-test", dropAt, MAXTS);
    const mean = (ms: typeof after) => ms.reduce((x, m) => x + m.coincidences, 0) / ms.length;
    expect(after.length).toBeGreaterThanOrEqual(3);
    expect(mean(after)).toBeLessThan(0.8 * mean(before));
    expect(r.agent.status().gapMinutes).toBe(0);
    const log = r.local.recentEvents(500).map((e) => e.code);
    expect(log).not.toContain("quarknet-daq-stall");
    expect(log).not.toContain("quarknet-events-lost");
    await r.stop();
  }, 120_000);

  it("the session that had no coincidences ends, and so does the alarm", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(150_000, 200);
    r.filter.fn = (l) => !/^[0-9A-F]{8} /.test(l);
    await r.run(130_000, 200);
    expect(r.reporter.has("quarknet-no-coincidences")).toBe(true);
    const config = r.agent.status().session?.config;
    if (config === undefined) throw new Error("no session");
    const first = r.agent.status().session?.id;
    const done = r.agent.reconfigure(config, "calibration");
    await r.until(() => r.agent.status().session?.id !== first && running(r)(), 60_000);
    await done;
    expect(r.agent.status().session?.purpose).toBe("calibration");
    expect(r.reporter.has("quarknet-no-coincidences")).toBe(false);
    await r.stop();
  }, 120_000);

  it("a DS line lost on the wire does not make the next interval look like lost events", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(150_000, 200);
    let dropped = 0;
    r.filter.fn = (l) => {
      if (dropped === 0 && /^DS [0-9A-F]{8} /.test(l)) {
        dropped += 1;
        return false;
      }
      return true;
    };
    await r.run(200_000, 200);
    expect(dropped).toBe(1);
    expect(r.local.recentEvents(500).map((e) => e.code)).not.toContain("quarknet-events-lost");
    const id = r.agent.status().session?.id ?? "";
    const checked = r.qn.scalerIntervals(id).filter((i) => i.received !== undefined);
    expect(checked.length).toBeGreaterThanOrEqual(3);
    for (const i of checked) expect(Math.abs(i.s[4] - (i.received ?? NaN))).toBeLessThanOrEqual(3);
    await r.stop();
  }, 120_000);

  it("coincidences that stop while the board still reports: no zero minutes, and it is said", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(150_000, 200);
    const from = r.now();
    r.filter.fn = (l) => !/^[0-9A-F]{8} /.test(l);
    await r.run(200_000, 200);
    expect(between(r, from, MAXTS)).toEqual([]);
    expect(r.reporter.has("quarknet-no-coincidences")).toBe(true);
    r.filter.fn = null;
    await r.run(10_000, 200);
    expect(r.reporter.has("quarknet-no-coincidences")).toBe(false);
    await r.stop();
    expect(between(r, from, MAXTS)).toEqual([]);
  }, 120_000);
});

describe("stopping while the board is silent", () => {
  it("stores no minute for the silence, and sends nothing after the end queries time out", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    await r.run(130_000, 500);
    const muteStart = r.now();
    r.mute.on = true;
    await r.run(200_000, 1000);
    await r.stop();
    const stored = r.qn.minutes("qn-test", 0, MAXTS);
    expect(stored.length).toBeGreaterThanOrEqual(1);
    for (const m of stored) expect(m.ts + MIN).toBeLessThanOrEqual(muteStart);
    const sent = r.writes.length;
    await r.run(20_000, 100);
    expect(r.writes.length).toBe(sent);
  }, 120_000);
});

describe("silent failures: resets and counter discontinuities (finding 3)", () => {
  it("minutes while the board was off are not emitted when it comes back reset", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    await r.run(130_000, 500);
    const muteStart = r.now();
    r.mute.on = true; // the board is off: nothing arrives
    await r.run(150_000, 1000);
    r.mute.on = false;
    r.board.powerCycle();
    await r.until(() => running(r)() && r.agent.status().session?.id !== first, 60_000);
    expect(r.qn.getSession(first)?.endReason).toBe("board reset");
    for (const m of r.qn.minutes("qn-test", 0, MAXTS)) {
      expect(m.ts + MIN).toBeLessThanOrEqual(muteStart);
    }
    expect(r.agent.status().gapMinutes).toBeGreaterThanOrEqual(1);
    await r.stop();
  }, 120_000);

  it("reset lines while the start sequence runs supersede it and restart the sequence", async () => {
    const r = await makeRig({ ...QUIET });
    r.drop.add("DG");
    await r.agent.start();
    await r.run(300);
    expect(r.agent.status().phase).toBe("starting");
    const cds = (): number => wire(r.writes).filter((w) => w === "CD").length;
    const before = cds();
    for (let i = 0; i < 3; i++) r.sources[0]?.push(ZERO_LINE, r.now());
    await r.run(200);
    expect(cds()).toBeGreaterThan(before); // restarted at once, not after the command timeout
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-board-reset")).toBe(true);
    r.drop.clear();
    await r.until(running(r), 60_000);
    await r.stop();
  }, 60_000);

  it("a counter that jumps back without a reset ends the session (counter discontinuity)", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    const src = r.sources[0] as TestSource;
    src.push(ev(0x10000000, 0x0f000000), r.now());
    await r.run(100);
    src.push(ev(0x10000400, 0x0f000000), r.now());
    await r.run(100);
    src.push(ev(0x90000000, 0x0f000000), r.now()); // 86 s of ticks after 0.1 s of host time
    await r.until(() => r.agent.status().session?.id !== first && running(r)(), 60_000);
    expect(r.qn.getSession(first)?.endReason).toBe("counter discontinuity");
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-counter-discontinuity")).toBe(
      true,
    );
    await r.stop();
  }, 60_000);

  it("a 32-bit rollover is not a discontinuity", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    const first = r.agent.status().session?.id ?? "";
    const src = r.sources[0] as TestSource;
    src.push(ev(0xffffff00, 0xfff00000), r.now());
    await r.run(100);
    src.push(ev(0x00000200, 0x0ff00000 - 0x0ff00000), r.now()); // wraps forward by 0x300 ticks
    await r.run(500);
    expect(r.agent.status().session?.id).toBe(first);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-counter-discontinuity")).toBe(
      false,
    );
    await r.stop();
  });
});

describe("silent failures: scaler pairs (finding 4)", () => {
  it("a missed DS moves the interval start to the ST, so the next row spans one display", async () => {
    const r = await makeRig({ ...QUIET });
    let seen = 0;
    r.filter.fn = (t) => !(/^DS [0-9A-F]{8} /.test(t) && ++seen === 1);
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(190_000, 500);
    const rows = r.qn.scalerIntervals(sid);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const row = rows[0] as (typeof rows)[number];
    expect(row.endMs - row.startMs).toBeGreaterThan(55_000);
    expect(row.endMs - row.startMs).toBeLessThan(65_000);
    expect(row.resetBefore).toBe(true);
    await r.stop();
  }, 120_000);

  it("a DS without its ST starts the next interval at the DS", async () => {
    const r = await makeRig({ ...QUIET });
    let seen = 0;
    r.filter.fn = (t) => !(/^ST \d{4} /.test(t) && ++seen === 1);
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(190_000, 500);
    const rows = r.qn.scalerIntervals(sid);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const row = rows[0] as (typeof rows)[number];
    expect(row.endMs - row.startMs).toBeGreaterThan(55_000);
    expect(row.endMs - row.startMs).toBeLessThan(65_000);
    expect(row.resetBefore).toBe(true);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-unpaired-scalers")).toBe(true);
    await r.stop();
  }, 120_000);
});

describe("silent failures: host clock against GPS (finding 5)", () => {
  it("host ahead of GPS: the offset is measured, reported, and minutes close on GPS time", async () => {
    const r = await makeRig({ gpsValid: true, gpsSkewMs: -10_000 });
    await r.agent.start();
    await r.until(running(r));
    const sid = r.agent.status().session?.id ?? "";
    await r.run(260_000, 250);
    const s = r.agent.status();
    expect(s.clock.source).toBe("gps");
    expect(s.clock.offsetMs).toBeLessThan(-9000);
    expect(s.clock.offsetMs).toBeGreaterThan(-11_000);
    expect(r.reporter.has("quarknet-host-clock-offset")).toBe(true);
    const p = r.agent.panelStatus().clock;
    expect(p.source).toBe("gps");
    expect(p.synchronized).toBe(false);
    const minutes = r.qn.minutes("qn-test", 0, MAXTS).filter((m) => m.timing === "full");
    expect(minutes.length).toBeGreaterThanOrEqual(2);
    for (const m of minutes) {
      expect(m.coincidences).toBe(r.qn.triggersBetween(sid, m.ts, m.ts + MIN).length);
    }
    expect(s.lateItems).toBe(0);
    await r.stop();
  }, 120_000);

  it("a small offset is reported but raises nothing", async () => {
    const r = await makeRig({ gpsValid: true });
    await r.agent.start();
    await r.until(running(r));
    await r.run(30_000, 250);
    const s = r.agent.status();
    expect(s.clock.source).toBe("gps");
    expect(Math.abs(s.clock.offsetMs ?? 99_999)).toBeLessThan(1000);
    expect(r.reporter.has("quarknet-host-clock-offset")).toBe(false);
    await r.stop();
  }, 60_000);

  it("items that arrive for a minute already stored are counted and raise a condition; stored minutes are untouched", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    await r.run(200_000, 500);
    const stored = r.qn.minutes("qn-test", 0, MAXTS);
    expect(stored.length).toBeGreaterThanOrEqual(1);
    const src = r.sources[0] as TestSource;
    const old = r.now() - 150_000;
    src.push(ev(0x20000000, 0x1f000000), old);
    src.push(ev(0x20001000, 0x1f000000), old);
    src.push(ev(0x20002000, 0x1f000000), old);
    await r.run(1000, 250);
    expect(r.agent.status().lateItems).toBeGreaterThanOrEqual(1);
    expect(r.reporter.has("quarknet-late-items")).toBe(true);
    const again = r.qn.minutes("qn-test", 0, MAXTS).slice(0, stored.length);
    expect(again).toEqual(stored);
    await r.stop();
  }, 120_000);
});

describe("silent failures: API promises (findings 6, 7)", () => {
  it("reconfigure rejects when the session did not start (superseded by a lost connection)", async () => {
    const r = await makeRig();
    await r.agent.start();
    await r.until(running(r));
    const next = { ...r.agent.status().session!.config, origin: "calibration" as const };
    const outcome = r.agent.reconfigure(next, "calibration").then(
      () => "resolved",
      (e: unknown) => String(e),
    );
    r.sources[0]?.fail("usb unplugged");
    await r.run(3000);
    expect(await outcome).toMatch(/did not start/);
    await r.until(running(r), 60_000); // the agent recovers on its own
    await r.stop();
  }, 60_000);

  it("an unsolicited Syntax Err? is reported and does not touch a settled session", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    await r.run(5000, 250);
    const id = r.agent.status().session?.id;
    r.sources[0]?.push(" Syntax Err?", r.now());
    await r.run(500);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-board-error")).toBe(true);
    expect(r.agent.status().session?.id).toBe(id);
    expect(r.agent.status().phase).toBe("running");
    await r.stop();
  });

  it("a Syntax Err? right after CE is a failed start: the session ends and the start is retried", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    const id = r.agent.status().session?.id ?? "";
    r.sources[0]?.push(" Syntax Err?", r.now());
    await r.run(300, 50);
    expect(r.qn.getSession(id)?.endReason).toMatch(/Syntax Err/);
    expect(r.agent.status().lastError?.code).toBe("quarknet-start-failed");
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-board-error")).toBe(true);
    await r.until(() => running(r)() && r.agent.status().session?.id !== id, 60_000);
    await r.stop();
  }, 60_000);
});

describe("silent failures: sessions left open, status, bookkeeping (findings 8, 9, 10, 11, 12)", () => {
  const cfg = {
    activeChannels: [0, 1],
    fold: 2,
    gateTicks: 10,
    thresholdsMv: { "0": 1, "1": 1, "2": 1, "3": 1 },
    statusIntervalMin: 1,
    origin: "default" as const,
  };

  it("a session a previous run left open ends at its newest recorded activity, not at restart time", async () => {
    const r = await makeRig();
    r.qn.insertSession({
      id: "stale",
      deviceId: "qn-test",
      startedAt: 1000,
      purpose: "science",
      config: cfg,
    });
    r.qn.insertScalerInterval("stale", {
      startMs: 2000,
      endMs: 6000,
      s: [1, 1, 1, 1, 1],
      source: "ST",
      resetBefore: false,
    });
    r.local.appendRawLines([
      {
        deviceId: "qn-test",
        sessionId: "stale",
        hostTs: 7000,
        monotonicNs: "1",
        text: "DS 00000001 00000001 00000001 00000001 00000001",
        byteLength: 48,
        flags: 0,
      },
    ]);
    await r.agent.start();
    const s = r.qn.getSession("stale");
    expect(s?.endedAt).toBe(7000);
    expect(s?.endReason).toMatch(/previous run/);
    await r.stop();
  });

  it("panelStatus maps the session, restarts, clock and disk instead of constants", async () => {
    const r = await makeRig({ gpsValid: true, withDisk: true });
    await r.agent.start();
    await r.until(running(r));
    await r.run(10_000, 250);
    const q = r.agent.status();
    const p = r.agent.panelStatus();
    expect(p.session?.id).toBe(q.session?.id);
    expect(p.session?.startedAt).toBe(q.session?.startedAt);
    expect(p.restarts).toBe(1);
    expect(p.clock.source).toBe("gps");
    expect(p.disk.level).toBe("ok");
    expect(p.session?.counters.quarantinedLines).toBe(q.malformedLines);
    await r.stop();
  }, 60_000);

  it("a write the port rejects is logged and marked in the raw layer", async () => {
    const r = await makeRig({ ...QUIET });
    await r.agent.start();
    await r.until(running(r));
    r.failWrite.add("DS");
    await expect(r.agent.console("DS")).rejects.toThrow(/port write failed/);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-write-failed")).toBe(true);
    const rows = r.local
      .rawLinesBetween(0, MAXTS, 100_000)
      .filter((x) => x.text === "DS" && (x.flags & RAW_FLAG_MANUAL) !== 0);
    expect(rows).toHaveLength(2);
    expect(rows.filter((x) => (x.flags & RAW_FLAG_WRITE_FAILED) !== 0)).toHaveLength(1);
    expect(rows.every((x) => (x.flags & RAW_FLAG_MANUAL) !== 0)).toBe(true);
    await r.stop();
  });

  it("a minute that is already stored is counted and reported, not dropped silently", async () => {
    const r = await makeRig({ ...QUIET });
    // the first whole minute of the session: T0 is 30 s into a minute, the session starts a few s later
    const firstWhole = T0 - 30_000 + MIN;
    r.qn.insertMinute({
      deviceId: "qn-test",
      ts: firstWhole,
      sessionId: "older",
      coincidences: 99,
      untimed: 0,
      timing: "full",
      orphans: 0,
    });
    await r.agent.start();
    await r.until(running(r));
    await r.run(170_000, 500);
    expect(r.agent.status().duplicateMinutes).toBe(1);
    expect(r.local.recentEvents(50).some((e) => e.code === "quarknet-duplicate-minute")).toBe(true);
    expect(r.qn.minutes("qn-test", firstWhole, firstWhole + MIN)[0]?.coincidences).toBe(99);
    await r.stop();
  }, 60_000);

  it("minute coverage starts when CE is acknowledged, not when the start sequence began", async () => {
    const boundary = 1_700_000_040_000; // a minute edge
    // Probe run: how long after the start of the sequence does the session row appear, and CE settle?
    const probe = await makeRig({ t0: boundary - 3000 });
    await probe.agent.start();
    await probe.until(running(probe), 30_000, 10);
    const dStart = (probe.agent.status().session?.startedAt ?? 0) - (boundary - 3000);
    const dRunning = probe.now() - (boundary - 3000);
    await probe.stop();
    expect(dRunning - dStart).toBeGreaterThanOrEqual(100);
    // Real run: the minute edge falls between the session row and the CE acknowledgement.
    const t0 = boundary - Math.round((dStart + dRunning) / 2);
    const r = await makeRig({ t0 });
    await r.agent.start();
    await r.until(running(r), 30_000, 10);
    const startedAt = r.agent.status().session?.startedAt ?? 0;
    expect(startedAt).toBeLessThan(boundary);
    expect(r.now()).toBeGreaterThanOrEqual(boundary);
    await r.run(140_000, 500);
    const first = r.qn.minutes("qn-test", 0, MAXTS)[0];
    expect(first?.ts).toBe(boundary + MIN); // the minute that began before CE was acknowledged is partial
    await r.stop();
  }, 60_000);
});
