import { describe, expect, it } from "vitest";
import type { QnAgentEvent } from "../agent.js";
import { measurePoint, PointDiscardedError, type CalibrationAgent } from "./scan.js";

/**
 * The LEOPARD board (firmware 1.12, 2026-11-23) still sent one periodic `ST` + `DS` pair inside a
 * calibration point although `ST 3 255` had been acknowledged. `ST 3` resets the counters at that
 * display, so the point's counts are the ST's DS counts plus the final DS counts.
 */
function fakeAgent(): { agent: CalibrationAgent; emit: (e: QnAgentEvent) => void } {
  const listeners: ((e: QnAgentEvent) => void)[] = [];
  let ds = 0;
  const session = {
    id: "s1",
    purpose: "calibration",
    config: {
      activeChannels: [0, 1],
      fold: 2,
      gateTicks: 10,
      thresholdsMv: { "0": 900, "1": 925, "2": 925, "3": 20 },
      statusIntervalMin: 255,
      origin: "calibration",
    },
  };
  const replies = [
    // DS right after RB
    { type: "scalers", s: [12, 4, 0, 0, 3], cpldTime: 0xd8ec0e7a },
    // DS at the end, counts since the ST reset
    { type: "scalers", s: [127, 41, 0, 0, 31], cpldTime: 0xe79aa08b },
  ];
  const agent = {
    status: () => ({ session }),
    onEvent: (f: (e: QnAgentEvent) => void) => {
      listeners.push(f);
      return () => listeners.splice(listeners.indexOf(f), 1);
    },
    controller: {
      send: (cmd: string) => Promise.resolve(cmd === "DS" ? (replies[ds++] ?? null) : null),
    },
  } as unknown as CalibrationAgent;
  return { agent, emit: (e) => listeners.forEach((f) => f(e)) };
}

describe("a periodic ST inside a point (real board behaviour)", () => {
  it("adds the ST's counts instead of discarding the point", async () => {
    const { agent, emit } = fakeAgent();
    let t = 0;
    const point = await measurePoint(agent, 900, {
      seconds: 10,
      now: () => t,
      sleep: (ms) => {
        emit({ kind: "status-report", sessionId: "s1", at: 6_000, resets: true });
        emit({
          kind: "scalers",
          sessionId: "s1",
          interval: {
            startMs: 0,
            endMs: 6_000,
            s: [165, 56, 0, 0, 35],
            source: "ST",
            resetBefore: true,
          },
          ratesPerMin: null,
          sigmaPerMin: null,
        });
        t += ms;
        return Promise.resolve();
      },
    });
    expect(point.singles).toEqual([165 + 127, 56 + 41, 0, 0]);
    expect(point.coincidences).toBe(35 + 31);
    expect(point.warnings.join(" ")).toMatch(/periodic ST/);
  });

  const stScalers: QnAgentEvent = {
    kind: "scalers",
    sessionId: "s1",
    interval: { startMs: 0, endMs: 6_000, s: [165, 56, 0, 0, 35], source: "ST", resetBefore: true },
    ratesPerMin: null,
    sigmaPerMin: null,
  };
  const run = (agent: CalibrationAgent, during: () => void): Promise<unknown> => {
    let t = 0;
    return measurePoint(agent, 900, {
      seconds: 10,
      now: () => t,
      sleep: (ms) => {
        during();
        t += ms;
        return Promise.resolve();
      },
    }).then(
      (p) => p,
      (e: unknown) => e,
    );
  };

  it("discards the point when an ST report came but its DS counts never did", async () => {
    const { agent, emit } = fakeAgent();
    const out = await run(agent, () =>
      emit({ kind: "status-report", sessionId: "s1", at: 6_000, resets: true }),
    );
    expect(out).toBeInstanceOf(PointDiscardedError);
    expect((out as PointDiscardedError).reason).toMatch(/could not be read/);
  });

  it("discards the point when a periodic DS came without its ST (counters reset, counts lost)", async () => {
    const { agent, emit } = fakeAgent();
    const out = await run(agent, () =>
      emit({ kind: "unpaired-scalers", sessionId: "s1", at: 6_000 }),
    );
    expect(out).toBeInstanceOf(PointDiscardedError);
    expect((out as PointDiscardedError).reason).toMatch(/could not be read/);
  });

  it("does not add a display whose ST arrived before the point started (counts from before RB)", async () => {
    const { agent, emit } = fakeAgent();
    const out = await run(agent, () => emit(stScalers));
    expect(out).not.toBeInstanceOf(Error);
    const p = out as { singles: number[]; coincidences: number };
    expect(p.singles).toEqual([127, 41, 0, 0]);
    expect(p.coincidences).toBe(31);
  });
});
