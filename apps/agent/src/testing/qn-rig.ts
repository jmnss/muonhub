/** Test rig: a QuarkNetAgent on the virtual QuarkNet board with a simulated clock (excluded from the build). */
import { expect, vi } from "vitest";
import { createVirtualQuarkNet, type VirtualQuarkNet } from "@muonhub/simulator";
import { QuarkNetConfigSchema, type QuarkNetConfig } from "../config.js";
import { memoryLogger } from "../log.js";
import { Reporter } from "../reporter.js";
import type { AgentChunk, AgentLineSource, SourceFactory } from "../sources/types.js";
import { createSqliteStore, openNodeSqlite } from "../store/sqlite.js";
import { QuarkNetAgent } from "../quarknet/agent.js";
import { QuarkNetStore } from "../quarknet/store.js";

export const T0 = 1_700_000_010_000;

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

export const LEOPARD: QuarkNetConfig = QuarkNetConfigSchema.parse({
  activeChannels: [0, 1],
  fold: 2,
  gateTicks: 12,
  thresholdsMv: { "0": 300, "1": 400 },
});

export interface Rig {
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

export async function makeRig(
  o: { seed?: number; cpldHz?: number; io?: boolean } = {},
): Promise<Rig> {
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
      // Real sockets need real event-loop turns (use fake timers without setImmediate).
      if (o.io === true) await new Promise<void>((r) => setImmediate(r));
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

export async function startedRig(
  o: { seed?: number; cpldHz?: number; io?: boolean } = {},
): Promise<Rig> {
  const r = await makeRig(o);
  await r.agent.start();
  for (let t = 0; t < 30_000 && r.agent.status().phase !== "running"; t += 50) await r.run(50);
  expect(r.agent.status().phase).toBe("running");
  return r;
}
