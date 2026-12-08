import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startedRig, type Rig } from "../testing/qn-rig.js";

/**
 * After `RB` the LEOPARD board sends no event lines until the next `CE` (2026-11-23: 88 minutes of
 * two calibration sessions were stored as "0 coincidences" while the scalers counted about 800 per
 * minute). A calibration session therefore yields no per-minute records (ADR-006: missing is not 0).
 */
let rig: Rig | null = null;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await rig?.stop();
  rig = null;
  vi.useRealTimers();
});

describe("minutes of a calibration session", () => {
  it("are never stored, and science minutes resume afterwards", async () => {
    rig = await startedRig();
    const { agent, qn } = rig;
    const science = agent.status().session;
    if (science === null) throw new Error("no session");
    await rig.drive(agent.reconfigure(science.config, "calibration"), 60_000, 50);
    const calId = agent.status().session?.id;
    await rig.run(4 * 60_000, 200);
    await rig.drive(agent.reconfigure(science.config, "science"), 60_000, 50);
    await rig.run(3 * 60_000, 200);
    const minutes = qn.minutes("qn-test", 0, Number.MAX_SAFE_INTEGER);
    expect(minutes.filter((m) => m.sessionId === calId)).toEqual([]);
    const after = minutes.filter((m) => m.sessionId === agent.status().session?.id);
    expect(after.length).toBeGreaterThanOrEqual(1);
    expect(after.every((m) => m.coincidences > 0)).toBe(true);
  }, 60_000);
});
