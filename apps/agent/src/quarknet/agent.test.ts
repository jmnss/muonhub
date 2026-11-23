import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVirtualQuarkNet, type VirtualQuarkNet } from "@muonhub/simulator";
import { QuarkNetConfigSchema, type QuarkNetConfig } from "../config.js";
import { memoryLogger } from "../log.js";
import { Reporter } from "../reporter.js";
import type { AgentChunk, AgentLineSource, SourceFactory } from "../sources/types.js";
import { createSqliteStore, openNodeSqlite } from "../store/sqlite.js";
import { RAW_FLAG_MANUAL, RAW_FLAG_OUTGOING, type LocalStore } from "../store/types.js";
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
  } = {},
): Promise<Rig> {
  let now = T0;
  const driver = await openNodeSqlite(":memory:");
  const local = createSqliteStore(driver, () => now);
  const qn = new QuarkNetStore(driver);
  const reporter = new Reporter(memoryLogger(), () => now);
  const board = createVirtualQuarkNet({
    seed: 11,
    nowMs: () => now,
    gpsValid: o.gpsValid ?? false,
  });
  board.drainLines();
  const writes: string[] = [];
  const sources: TestSource[] = [];
  const drop = new Set<string>();
  const ignore = new Set<string>();
  const pump = (src: TestSource): void => {
    for (const l of board.drainLines()) src.push(l, now);
  };
  const factory: SourceFactory = {
    description: "test board",
    baud: 115200,
    reconnect: true,
    open: () => {
      const src: TestSource = new TestSource(async (text) => {
        writes.push(text);
        const cmd = text.replace(/\r$/, "");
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
