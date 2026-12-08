import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PlateauPoint } from "../calibration/plateau.js";
import type { HvView, QnOps } from "../ops.js";
import { runConsole, runHv, runThreshold, type CliIo } from "./commands.js";
import { openStandalone } from "./standalone.js";

function io(answers: (string | null)[]): {
  io: CliIo;
  out: string[];
  err: string[];
  asked: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const queue = [...answers];
  return {
    out,
    err,
    asked,
    io: {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      ask: (q) => {
        asked.push(q);
        return Promise.resolve(queue.length === 0 ? null : (queue.shift() as string | null));
      },
      status: () => undefined,
      clearStatus: () => undefined,
      onInterrupt: () => () => undefined,
    },
  };
}

const pt = (x: number, rate: number): PlateauPoint => ({
  x,
  seconds: 120,
  requestedSeconds: 120,
  singles: [100, 100, 0, 0],
  coincidences: rate * 2,
  ratePerMin: rate,
  sigmaPerMin: Math.sqrt(rate * 2) / 2,
  singlesPerMin: [50, 50, 0, 0],
  singlesSigmaPerMin: [5, 5, 0, 0],
  interval: { hostSeconds: 120, method: "host" },
  warnings: [],
});

function hvStub(): { ops: QnOps; calls: string[] } {
  const calls: string[] = [];
  const points: PlateauPoint[] = [];
  const discarded: { x: number; reason: string }[] = [];
  const view = (): HvView => ({
    channel: 1,
    referenceChannel: 0,
    seconds: 120,
    state: "active",
    points: [...points],
    discarded: [...discarded],
    suggestion: null,
  });
  const ops = {
    hvStart: () => Promise.resolve(view()),
    hvMeasure: (input: string, h?: { onCommand?: (t: string) => void }) => {
      calls.push(`measure ${input}`);
      h?.onCommand?.("RB");
      if (input === "0.5") discarded.push({ x: 0.5, reason: "board reset" });
      if (input === "0.5")
        return Promise.resolve({
          ok: false,
          kind: "discarded",
          reason: "board reset",
          view: view(),
        });
      points.push(pt(Number(input.replace(",", ".")), 10));
      return Promise.resolve({
        ok: true,
        point: points[points.length - 1] as PlateauPoint,
        view: view(),
      });
    },
    hvRemoveLast: () => {
      calls.push("undo");
      points.pop();
      return Promise.resolve(view());
    },
    hvFinish: (a: { action: string; volts?: string }) => {
      calls.push(`finish ${a.action} ${a.volts ?? ""}`.trim());
      return Promise.resolve({
        calibration: {
          schemaVersion: 2,
          deviceId: "qn",
          version: 1,
          validFrom: 0,
          parameters: { hvCh1V: { value: 0.9, unit: "V", origin: "manual", locked: false } },
          authorUid: "x",
          createdAt: 0,
        },
        plateau: view(),
        restore: { ok: true },
      });
    },
    hvStop: () => {
      calls.push("stop");
      return Promise.resolve({ ok: true });
    },
    abort: () => Promise.resolve(true),
  } as unknown as QnOps;
  return { ops, calls };
}

describe("runHv prompt loop", () => {
  it("re-prompts on a bad voltage (never 0), measures good ones, undoes, discards a reset point, saves an override", async () => {
    const { ops, calls } = hvStub();
    const t = io(["abc", "0", "0,85", "0.5", "900 mV", "u", "d", "0.9"]);
    const code = await runHv(ops, t.io, { channel: 1, reference: 0, seconds: 120 });
    expect(code).toBe(0);
    expect(calls).toEqual([
      "measure 0,85",
      "measure 0.5",
      "measure 900 mV",
      "undo",
      "finish override 0.9",
    ]);
    expect(t.err.join("\n")).toMatch(/abc/);
    expect(t.err.join("\n")).toContain("board reset");
    expect(t.out.join("\n")).toContain("> RB");
    expect(t.out.join("\n")).toContain("Saved calibration version 1");
    expect(t.out.join("\n")).toContain("hvCh1V = 0.9 V");
    expect(t.out.join("\n")).toContain("Discarded (not plotted): point at 0.5 V");
  });

  it("closing the input stops the session without saving", async () => {
    const { ops, calls } = hvStub();
    const t = io(["0.85"]);
    expect(await runHv(ops, t.io, { channel: 1, reference: 0, seconds: 120 })).toBe(1);
    expect(calls.at(-1)).toBe("stop");
    expect(calls.some((c) => c.startsWith("finish"))).toBe(false);
  });
});

describe("runConsole", () => {
  const stub = (sent: string[]): QnOps =>
    ({
      console: (line: string) => {
        sent.push(line);
        return Promise.resolve({
          line,
          response: null,
          newSession: line.startsWith("ST") ? `console command: ${line}` : null,
          commands: [line],
        });
      },
    }) as unknown as QnOps;

  it("REPL sends each line, prints the log line and the new-session note, and leaves on exit", async () => {
    const sent: string[] = [];
    const t = io(["DS", "", "ST 3 5", "bad\u0001", "exit", "DG"]);
    expect(await runConsole(stub(sent), t.io, [])).toBe(0);
    expect(sent).toEqual(["DS", "ST 3 5"]);
    expect(t.out.join("\n")).toContain("> DS");
    expect(t.out.join("\n")).toContain("(new session: console command: ST 3 5)");
    expect(t.err.join("\n")).toContain("not sent");
  });

  it("--send runs non-interactively and fails when a line is refused", async () => {
    const sent: string[] = [];
    const t = io([]);
    expect(await runConsole(stub(sent), t.io, ["DS", "TL"])).toBe(0);
    expect(sent).toEqual(["DS", "TL"]);
    expect(await runConsole(stub(sent), io([]).io, ["a\r\nb"])).toBe(1);
  });
});

describe("standalone mode", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("builds the same agent on the configured store and answers status and a console query", async () => {
    dir = mkdtempSync(join(tmpdir(), "mhs-"));
    const cfg = join(dir, "agent.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        deviceType: "quarknet-6000",
        stateDir: join(dir, "state"),
        runtimeDir: dir,
        source: { kind: "virtual", seed: 5 },
        panel: { enabled: false },
        mirror: { enabled: false },
        quarknet: { activeChannels: [0, 1], fold: 2 },
      }),
    );
    const log: string[] = [];
    const s = await openStandalone({ configPath: cfg, port: undefined, log: (l) => log.push(l) });
    try {
      const st = await s.ops.status();
      expect(st.phase).toBe("running");
      expect(st.session?.config.activeChannels).toEqual([0, 1]);
      const r = await s.ops.console("DS");
      expect(r.response?.type).toBe("scalers");
      expect(log.join("\n")).toContain("agent.db");
    } finally {
      await s.close();
    }
  }, 60_000);

  it("--port without a configuration file needs no setup and refuses a non-QuarkNet config", async () => {
    dir = mkdtempSync(join(tmpdir(), "mhs-"));
    const bad = join(dir, "cw.json");
    writeFileSync(bad, JSON.stringify({ deviceType: "munra", source: { kind: "virtual" } }));
    await expect(
      openStandalone({ configPath: bad, port: "/dev/null", log: () => undefined }),
    ).rejects.toThrow(/quarknet-6000/);
  });
});

describe("standalone without the board", () => {
  it("says at once that the device is missing, and leaves the state directory unlocked", async () => {
    const d = mkdtempSync(join(tmpdir(), "mhs-"));
    const open = () =>
      openStandalone({
        configPath: join(d, "none.json"),
        port: join(d, "no-such-device"),
        stateDir: d,
        log: () => undefined,
      });
    await expect(open()).rejects.toThrow(/not connected.*no-such-device/);
    await expect(open()).rejects.toThrow(/not connected/);
    rmSync(d, { recursive: true, force: true });
  });
});

describe("runThreshold", () => {
  it("sends only the request fields (the daemon's body schema is strict)", async () => {
    let sent: unknown;
    const ops = {
      thresholdScan: (o: unknown) => {
        sent = o;
        return Promise.resolve({
          points: [],
          discarded: [],
          stopped: "completed",
          restore: { ok: true },
          suggestion: {
            x: null,
            reason: "no clear noise kink",
            kinkMv: null,
            uncertainty: null,
            slopes: null,
            warnings: [],
          },
        });
      },
      abort: () => Promise.resolve(false),
    } as unknown as QnOps;
    const t = io([]);
    const c = { cmd: "threshold", channel: 0, fromMv: 100, toMv: 300, stepMv: 100, seconds: 5 };
    expect(await runThreshold(ops, t.io, c)).toBe(0);
    expect(Object.keys(sent as object).sort()).toEqual([
      "channel",
      "fromMv",
      "seconds",
      "stepMv",
      "toMv",
    ]);
  });
});
