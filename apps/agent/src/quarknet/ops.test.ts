import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAW_FLAG_MANUAL, RAW_FLAG_OUTGOING } from "../store/types.js";
import { startedRig, T0, type Rig } from "../testing/qn-rig.js";
import { applyCalibrationToConfig } from "./calibration/result.js";
import { buildCalibration } from "./calibration/result.js";
import { QnOpsError, QuarkNetOps } from "./ops.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(): Promise<{ rig: Rig; ops: QuarkNetOps }> {
  const rig = await startedRig();
  return { rig, ops: new QuarkNetOps(rig.agent, { now: rig.now }) };
}

const errorOf = async (p: Promise<unknown>): Promise<QnOpsError> => {
  try {
    await p;
  } catch (e) {
    return e as QnOpsError;
  }
  throw new Error("expected a rejection");
};

describe("QuarkNetOps.console", () => {
  it("rejects CR/LF and other control characters anywhere in the line, with status 400", async () => {
    const { rig, ops } = await setup();
    const writesBefore = rig.writes.length;
    for (const line of ["DS\r\nST 3 5", "DS\r", "DS\n", "D\tS", "", "x".repeat(65), "é"]) {
      const e = await errorOf(ops.console(line));
      expect(e).toBeInstanceOf(QnOpsError);
      expect(e.status).toBe(400);
    }
    expect(rig.writes.length).toBe(writesBefore);
    await rig.stop();
  });

  it("a query stays in the session; a config command starts a new one and is recorded as manual", async () => {
    const { rig, ops } = await setup();
    const before = rig.agent.status().session?.id;
    const q = await rig.drive(ops.console("DS"));
    expect(q.response?.type).toBe("scalers");
    expect(q.newSession).toBeNull();
    expect(q.commands).toEqual(["DS"]);
    expect(rig.agent.status().session?.id).toBe(before);

    const c = await rig.drive(ops.console("ST 3 5"));
    expect(c.newSession).toBe("console command: ST 3 5");
    expect(c.commands).toContain("ST 3 5"); // every command the line caused is listed, queries included
    expect(rig.agent.status().session?.id).not.toBe(before);
    const manual = rig.agent.localStore
      .rawLinesBetween(0, Number.MAX_SAFE_INTEGER)
      .filter((r) => r.text === "ST 3 5" && (r.flags & RAW_FLAG_OUTGOING) !== 0);
    expect(manual).toHaveLength(1);
    expect((manual[0]?.flags ?? 0) & RAW_FLAG_MANUAL).toBe(RAW_FLAG_MANUAL);
    await rig.stop();
  });
});

describe("QuarkNetOps.console guards (finding 2)", () => {
  it("refuses a command that changes the board while a job runs, but still answers a query", async () => {
    const { rig, ops } = await setup();
    const p = ops.scalers(20);
    p.catch(() => undefined);
    await rig.run(500);
    const before = rig.writes.length;
    for (const line of ["ST 3 5", "WC 00 00", "SA 1", "TL 0 300"]) {
      const e = await errorOf(ops.console(line));
      expect(e.status).toBe(409);
    }
    expect(rig.writes.length).toBe(before);
    await ops.abort();
    await rig.drive(p).catch(() => undefined);
    await rig.stop();
  });

  it("refuses a changing command and SA while an HV session is open; queries pass", async () => {
    const { rig, ops } = await setup();
    await rig.drive(ops.hvStart({ channel: 1, referenceChannel: 0, seconds: 10 }));
    const before = rig.writes.length;
    expect((await errorOf(ops.console("ST 3 5"))).status).toBe(409);
    expect((await errorOf(ops.console("sa 1"))).status).toBe(409);
    expect(rig.writes.length).toBe(before);
    expect((await rig.drive(ops.console("DS"))).response?.type).toBe("scalers");
    await rig.drive(ops.hvStop());
    await rig.stop();
  });

  it("SA 1 goes out through the console in an idle science session, like the panel button", async () => {
    const { rig, ops } = await setup();
    const r = await rig.drive(ops.console("SA 1"));
    expect(r.commands).toContain("SA 1");
    expect(rig.writes).toContain("SA 1");
    await rig.stop();
  });
});

describe("QuarkNetOps.scalers", () => {
  it("measures one point with integer counts and restores the session", async () => {
    const { rig, ops } = await setup();
    const commands: string[] = [];
    const r = await rig.drive(ops.scalers(10, { onCommand: (c) => commands.push(c) }));
    expect(r.point.singles.every(Number.isInteger)).toBe(true);
    expect(Number.isInteger(r.point.coincidences)).toBe(true);
    expect(r.point.seconds).toBeGreaterThanOrEqual(10);
    expect(commands).toContain("RB");
    expect(commands.filter((c) => c === "DS").length).toBeGreaterThanOrEqual(2);
    expect(r.restore.ok).toBe(true);
    expect(rig.agent.status().session?.purpose).toBe("science");
    await rig.stop();
  });

  it("rejects seconds out of range with 400", async () => {
    const { rig, ops } = await setup();
    expect((await errorOf(ops.scalers(0))).status).toBe(400);
    expect((await errorOf(ops.scalers(99999))).status).toBe(400);
    await rig.stop();
  });
});

describe("QuarkNetOps.thresholdScan", () => {
  it("streams one point per step and returns a suggestion field", async () => {
    const { rig, ops } = await setup();
    const xs: number[] = [];
    const out = await rig.drive(
      ops.thresholdScan(
        { channel: 0, fromMv: 100, toMv: 300, stepMv: 100, seconds: 10 },
        { onPoint: (p) => xs.push(p.x) },
      ),
    );
    expect(xs).toEqual([100, 200, 300]);
    expect(out.points).toHaveLength(3);
    expect(out.stopped).toBe("completed");
    expect(out.restore.ok).toBe(true);
    await rig.stop();
  });

  it("rejects seconds that are not an integer 1..3600 (finding 4)", async () => {
    const { rig, ops } = await setup();
    const base = { channel: 0, fromMv: 100, toMv: 200, stepMv: 100 };
    for (const seconds of [0, 1.5, 3601, 1e9, Infinity, NaN]) {
      expect((await errorOf(ops.thresholdScan({ ...base, seconds }))).status).toBe(400);
    }
    await rig.stop();
  });

  it("abort() stops the scan cleanly and restores", async () => {
    const { rig, ops } = await setup();
    const p = ops.thresholdScan({ channel: 0, fromMv: 100, toMv: 900, stepMv: 100, seconds: 30 });
    await rig.run(2000);
    expect(await ops.abort()).toBe(true);
    const out = await rig.drive(p);
    expect(out.stopped).toBe("aborted");
    expect(out.restore.ok).toBe(true);
    expect(rig.agent.status().session?.purpose).toBe("science");
    await rig.stop();
  });

  it("refuses a second job while one runs (409) and a bad range (400)", async () => {
    const { rig, ops } = await setup();
    expect(
      (
        await errorOf(
          ops.thresholdScan({ channel: 0, fromMv: 300, toMv: 100, stepMv: 100, seconds: 5 }),
        )
      ).status,
    ).toBe(400);
    const p = ops.scalers(20);
    await rig.run(500);
    expect((await errorOf(ops.scalers(5))).status).toBe(409);
    await ops.abort();
    await rig.drive(p).catch(() => undefined);
    await rig.stop();
  });
});

describe("QuarkNetOps HV plateau", () => {
  it("two typed points, a bad one never measured, undo, override saves a calibration", async () => {
    const { rig, ops } = await setup();
    const v0 = await rig.drive(ops.hvStart({ channel: 1, referenceChannel: 0, seconds: 10 }));
    expect(v0.points).toEqual([]);
    const bad = await ops.hvMeasure("abc");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.kind).toBe("input");
    expect((await ops.hvView())?.points).toHaveLength(0);

    const m1 = await rig.drive(ops.hvMeasure("0,85"));
    expect(m1.ok).toBe(true);
    const m2 = await rig.drive(ops.hvMeasure("900 mV"));
    expect(m2.ok && m2.view.points.map((p) => p.x)).toEqual([0.85, 0.9]);
    const undone = await ops.hvRemoveLast();
    expect(undone.points.map((p) => p.x)).toEqual([0.85]);

    const none = await errorOf(ops.hvFinish({ action: "accept" }));
    expect(none.status).toBe(409); // no suggestion from one point
    const bad2 = await errorOf(ops.hvFinish({ action: "override", volts: "abc" }));
    expect(bad2.status).toBe(400);

    const done = await rig.drive(ops.hvFinish({ action: "override", volts: "0.9" }));
    expect(done.calibration?.version).toBe(1);
    expect(done.calibration?.parameters["hvCh1V"]).toMatchObject({
      value: 0.9,
      unit: "V",
      origin: "manual",
    });
    expect(done.restore.ok).toBe(true);
    expect(rig.qn.latestCalibration("qn-test")?.version).toBe(1);
    expect(await ops.hvView()).toBeNull();
    expect(rig.agent.status().session?.purpose).toBe("science");
    await rig.stop();
  });

  it("discard stops the session and saves nothing", async () => {
    const { rig, ops } = await setup();
    await rig.drive(ops.hvStart({ channel: 1, referenceChannel: 0, seconds: 10 }));
    await rig.drive(ops.hvMeasure("0.85"));
    const r = await rig.drive(ops.hvFinish({ action: "discard" }));
    expect(r.calibration).toBeNull();
    expect(rig.qn.latestCalibration("qn-test")).toBeNull();
    expect(await ops.hvView()).toBeNull();
    await rig.stop();
  });
});

describe("calibrations list and apply", () => {
  it("applyCalibrationToConfig takes the thresholds only and marks the origin", () => {
    const cal = buildCalibration({
      deviceId: "qn",
      version: 1,
      authorUid: "x",
      createdAt: 1,
      choices: [
        { kind: "threshold", channel: 0, value: 250, origin: "suggested" },
        { kind: "hv", channel: 1, value: 0.9, origin: "manual" },
      ],
    });
    const next = applyCalibrationToConfig(
      {
        activeChannels: [0, 1],
        fold: 2,
        gateTicks: 12,
        thresholdsMv: { "0": 300, "1": 400, "2": 0, "3": 0 },
        statusIntervalMin: 1,
        origin: "default",
      },
      cal,
    );
    expect(next.config.thresholdsMv).toEqual({ "0": 250, "1": 400, "2": 0, "3": 0 });
    expect(next.config.origin).toBe("calibration");
    expect(next.notes.join(" ")).toMatch(/hvCh1V.*potentiometer/);
  });

  it("apply reconfigures into a new session; an unknown version is 404", async () => {
    const { rig, ops } = await setup();
    rig.qn.saveCalibration(
      buildCalibration({
        deviceId: "qn-test",
        version: 1,
        authorUid: "x",
        createdAt: T0,
        choices: [{ kind: "threshold", channel: 0, value: 250, origin: "manual" }],
      }),
      {},
    );
    expect((await ops.calibrations()).map((c) => c.version)).toEqual([1]);
    expect((await errorOf(ops.applyCalibration(7))).status).toBe(404);
    const before = rig.agent.status().session?.id;
    const r = await rig.drive(ops.applyCalibration(1));
    expect(r.thresholdsMv["0"]).toBe(250);
    expect(rig.agent.status().session?.id).not.toBe(before);
    expect(rig.agent.status().session?.config.thresholdsMv["0"]).toBe(250);
    expect(rig.agent.status().session?.config.origin).toBe("calibration");
    await rig.stop();
  });
});
