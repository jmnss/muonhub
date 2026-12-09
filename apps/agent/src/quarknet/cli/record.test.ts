import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startedRig, type Rig } from "../../testing/qn-rig.js";
import { runRecord, stopSignalHandler } from "./record.js";

let rig: Rig;
let out: string[];
let err: string[];
let interrupt: (() => void) | null;
const io = {
  out: (l: string) => void out.push(l),
  err: (l: string) => void err.push(l),
};
const onStopSignal = (fn: () => void): (() => void) => {
  interrupt = fn;
  return () => {
    interrupt = null;
  };
};
beforeEach(async () => {
  vi.useFakeTimers();
  out = [];
  err = [];
  interrupt = null;
  rig = await startedRig();
});
afterEach(async () => {
  await rig.stop();
  vi.useRealTimers();
});
const text = (): string => out.join("\n");

describe("runRecord", () => {
  it("prints each complete minute and, on an interrupt, ends the session and summarises", async () => {
    const id = rig.agent.status().session?.id ?? "";
    const done = runRecord(rig.agent, io, { onStopSignal, now: rig.now });
    await rig.run(4 * 60_000, 200);
    const stored = rig.qn.minutes("qn-test", 0, Number.MAX_SAFE_INTEGER);
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const m of stored) {
      expect(text()).toContain(`${new Date(m.ts).toISOString().slice(0, 16)}Z`);
      expect(text()).toContain(`${String(m.coincidences)} ± `);
    }
    expect(text()).toMatch(/Ch0 [\d.]+.*Ch1 [\d.]+/);
    interrupt?.();
    expect(await rig.drive(done, 60_000, 50)).toBe(0);
    expect(rig.qn.getSession(id)?.endReason).toBe("agent stopped");
    const all = rig.qn.minutes("qn-test", 0, Number.MAX_SAFE_INTEGER);
    const n = all.reduce((a, m) => a + m.coincidences, 0);
    expect(text()).toContain(`${String(all.length)} complete minutes, ${String(n)} coincidences`);
    expect(interrupt).toBeNull();
  }, 60_000);

  it("stops by itself after the requested time", async () => {
    const done = runRecord(rig.agent, io, { onStopSignal, now: rig.now, minutes: 2 });
    expect(await rig.drive(done, 4 * 60_000, 200)).toBe(0);
    expect(rig.agent.status().session).toBeNull();
  }, 60_000);

  it("says every minute that nothing is being recorded while the board is not running", async () => {
    const phase = "error";
    const real = rig.agent.status();
    const agent = {
      status: () => ({ ...real, phase, connection: "disconnected", lastError: null }),
      onEvent: () => () => undefined,
      stop: () => Promise.resolve(),
    } as unknown as Parameters<typeof runRecord>[0];
    const done = runRecord(agent, io, { onStopSignal, now: rig.now });
    await rig.run(130_000, 1000);
    expect(err.filter((l) => /NOT RECORDING/.test(l))).toHaveLength(2);
    interrupt?.();
    // It ended without recording anything: a script running it must not go on as if it had.
    expect(await rig.drive(done, 5000, 50)).toBe(3);
  }, 60_000);

  it("says it while the board runs but no minute can be recorded, and how long", async () => {
    const real = rig.agent.status();
    let conditions = [
      { code: "quarknet-no-coincidences", message: "no coincidence for 75 s", since: rig.now() },
    ];
    const agent = {
      status: () => ({ ...real, phase: "running", connection: "connected", conditions }),
      onEvent: () => () => undefined,
      stop: () => Promise.resolve(),
    } as unknown as Parameters<typeof runRecord>[0];
    const done = runRecord(agent, io, { onStopSignal, now: rig.now });
    await rig.run(130_000, 1000);
    const said = err.filter((l) => /NOT RECORDING/.test(l));
    expect(said).toHaveLength(2);
    expect(said[1]).toMatch(/no coincidence for 75 s.*for 2 min/);
    conditions = [{ code: "disk-low", message: "disk low: 900 MB free", since: rig.now() }];
    await rig.run(61_000, 1000);
    expect(err.at(-1)).toMatch(/^WARNING: disk low: 900 MB free/);
    conditions = [
      {
        code: "disk-watch-unreadable",
        message:
          "cannot read the free space of /mnt/d; that drive is not guarded (check disk.watch)",
        since: rig.now(),
      },
    ];
    await rig.run(61_000, 1000);
    expect(err.at(-1)).toMatch(/^WARNING: cannot read the free space of \/mnt\/d/);
    conditions = [];
    interrupt?.();
    await rig.drive(done, 5000, 50);
  }, 60_000);

  it("warns about a minute without coincidences", async () => {
    let fire: (e: unknown) => void = () => undefined;
    const agent = {
      status: () => rig.agent.status(),
      onEvent: (fn: (e: unknown) => void) => {
        fire = fn;
        return () => undefined;
      },
      stop: () => Promise.resolve(),
    } as unknown as Parameters<typeof runRecord>[0];
    const done = runRecord(agent, io, { onStopSignal, now: rig.now });
    fire({
      kind: "minute",
      minute: {
        deviceId: "d",
        ts: 60_000,
        sessionId: "s",
        coincidences: 0,
        untimed: 0,
        timing: "full",
        orphans: 0,
      },
    });
    expect(err.join("\n")).toMatch(/no coincidences/);
    interrupt?.();
    await rig.drive(done, 5000, 50);
  });
});

describe("stopSignalHandler", () => {
  it("a closed terminal (two hang-ups at once) ends the session once; a second Ctrl-C forces out", () => {
    const calls: string[] = [];
    const h = stopSignalHandler(
      () => calls.push("stop"),
      (code) => calls.push(`exit ${String(code)}`),
    );
    h("SIGHUP");
    h("SIGHUP");
    h("SIGTERM");
    expect(calls).toEqual(["stop"]);
    h("SIGINT");
    expect(calls).toEqual(["stop", "exit 130"]);
  });
});
