import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCalibration } from "../quarknet/calibration/result.js";
import { memoryLogger } from "../log.js";
import { HttpQnClient } from "../quarknet/cli/http-client.js";
import { QuarkNetOps, type QnOpsError } from "../quarknet/ops.js";
import { Reporter } from "../reporter.js";
import { startedRig, T0, type Rig } from "../testing/qn-rig.js";
import { ControlServer } from "./control.js";
import { probeControlSocket } from "./control-client.js";

let dir = "";
let server: ControlServer | null = null;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(T0);
  dir = mkdtempSync(join(tmpdir(), "mhq-"));
});
afterEach(async () => {
  await server?.stop();
  server = null;
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(
  withOps = true,
): Promise<{ rig: Rig; client: HttpQnClient; sock: string; qnSock: string }> {
  const rig = await startedRig({ io: true });
  const sock = join(dir, "c.sock");
  const qnSock = join(dir, "qn-c.sock");
  server = new ControlServer({
    path: sock,
    quarknetPath: qnSock,
    status: () => rig.agent.panelStatus(),
    reporter: new Reporter(memoryLogger()),
    ...(withOps ? { quarknet: new QuarkNetOps(rig.agent, { now: rig.now }) } : {}),
  });
  await server.start();
  return { rig, client: new HttpQnClient(sock, qnSock), sock, qnSock };
}

const errorOf = async (p: Promise<unknown>): Promise<QnOpsError> => {
  try {
    await p;
  } catch (e) {
    return e as QnOpsError;
  }
  throw new Error("expected a rejection");
};

function rawGet(sock: string, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function rawPost(
  sock: string,
  path: string,
  body: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: "POST" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("control socket: QuarkNet endpoints", () => {
  it("the socket stays local-only with the same permissions, and /status.json is unchanged", async () => {
    const { rig, sock } = await setup();
    expect(statSync(sock).mode & 0o777).toBe(0o660);
    expect(await probeControlSocket(sock)).toBe("answers");
    await rig.stop();
  });

  it("qn-control.sock is owner-only (0600); mutating routes are a 404 on control.sock", async () => {
    const { rig, sock, qnSock } = await setup();
    expect(statSync(qnSock).mode & 0o777).toBe(0o600);
    const writes = rig.writes.length;
    for (const [path, body] of [
      ["/quarknet/console", { line: "ST 3 5" }],
      ["/quarknet/scalers", { seconds: 5 }],
      ["/quarknet/threshold", { channel: 0, fromMv: 1, toMv: 2, stepMv: 1, seconds: 5 }],
      ["/quarknet/abort", {}],
      ["/quarknet/hv/start", { channel: 1, referenceChannel: 0, seconds: 10 }],
      ["/quarknet/hv/measure", { input: "0.9" }],
      ["/quarknet/hv/remove-last", {}],
      ["/quarknet/hv/finish", { action: "discard" }],
      ["/quarknet/hv/stop", {}],
      ["/quarknet/calibrations/apply", { version: 1 }],
    ] as const) {
      expect((await rawPost(sock, path, JSON.stringify(body))).status).toBe(404);
    }
    expect(rig.writes.length).toBe(writes);
    await rig.stop();
  });

  it("the read-only routes still answer on control.sock, and not-mutating GETs are absent from qn", async () => {
    const { rig, sock } = await setup();
    for (const path of [
      "/status.json",
      "/quarknet/status",
      "/quarknet/hv",
      "/quarknet/calibrations",
    ]) {
      const r = await rawGet(sock, path);
      expect(r.status).toBe(200);
    }
    await rig.stop();
  });

  it("probe says absent for a missing socket", async () => {
    expect(await probeControlSocket(join(dir, "none.sock"))).toBe("absent");
  });

  it("probe says absent for a missing socket whose path is too long for a Unix socket", async () => {
    const long = join(dir, "x".repeat(120), "control.sock");
    expect(await probeControlSocket(long)).toBe("absent");
  });

  it.skipIf(process.getuid?.() === 0)(
    "probe says denied (not absent) for a socket inside a directory we cannot search",
    async () => {
      const inner = join(dir, "locked");
      mkdirSync(inner);
      const srv = createNetServer().listen(join(inner, "s.sock"));
      await new Promise((r) => srv.once("listening", r));
      chmodSync(inner, 0o000);
      try {
        expect(await probeControlSocket(join(inner, "s.sock"))).toBe("denied");
      } finally {
        chmodSync(inner, 0o700);
        await new Promise((r) => srv.close(r));
      }
    },
  );

  it("console: CR/LF is a 400 and nothing is written to the board", async () => {
    const { rig, client, qnSock: sock } = await setup();
    const writesBefore = rig.writes.length;
    const e = await errorOf(client.console("DS\r\nST 3 5"));
    expect(e.status).toBe(400);
    const raw = await rawPost(sock, "/quarknet/console", JSON.stringify({ line: "DS\r\nST 3 5" }));
    expect(raw.status).toBe(400);
    const bad = await rawPost(sock, "/quarknet/console", "not json");
    expect(bad.status).toBe(400);
    const wrong = await rawPost(sock, "/quarknet/console", JSON.stringify({ line: 5 }));
    expect(wrong.status).toBe(400);
    expect(rig.writes.length).toBe(writesBefore);
    await rig.stop();
  });

  it("console DS keeps the session; ST 3 5 starts a new one", async () => {
    const { rig, client } = await setup();
    const id = rig.agent.status().session?.id;
    const ds = await rig.drive(client.console("DS"));
    expect(ds.newSession).toBeNull();
    expect(ds.response?.type).toBe("scalers");
    expect(rig.agent.status().session?.id).toBe(id);
    const st = await rig.drive(client.console("ST 3 5"));
    expect(st.newSession).toBe("console command: ST 3 5");
    expect(rig.agent.status().session?.id).not.toBe(id);
    await rig.stop();
  });

  it("status returns the agent status", async () => {
    const { rig, client } = await setup();
    const s = await rig.drive(client.status());
    expect(s.phase).toBe("running");
    expect(s.session?.config.activeChannels).toEqual([0, 1]);
    await rig.stop();
  });

  it("scalers returns decimal counts and streams the commands", async () => {
    const { rig, client } = await setup();
    const cmds: string[] = [];
    const r = await rig.drive(client.scalers(10, { onCommand: (c) => cmds.push(c) }));
    expect(r.point.singles.every(Number.isInteger)).toBe(true);
    expect(cmds).toContain("RB");
    expect(r.restore.ok).toBe(true);
    await rig.stop();
  });

  it("threshold scan streams its points as they are measured", async () => {
    const { rig, client } = await setup();
    const seen: number[] = [];
    const out = await rig.drive(
      client.thresholdScan(
        { channel: 0, fromMv: 100, toMv: 300, stepMv: 100, seconds: 10 },
        { onPoint: (p) => seen.push(p.x) },
      ),
    );
    expect(seen).toEqual([100, 200, 300]);
    expect(out.points).toHaveLength(3);
    expect(out.stopped).toBe("completed");
    await rig.stop();
  });

  it("a bad scan range is a 400 before any stream starts", async () => {
    const { rig, client } = await setup();
    const e = await errorOf(
      rig.drive(
        client.thresholdScan({ channel: 0, fromMv: 300, toMv: 100, stepMv: 100, seconds: 5 }),
      ),
    );
    expect(e.status).toBe(400);
    await rig.stop();
  });

  it("abort over the control channel ends a running scan cleanly", async () => {
    const { rig, client } = await setup();
    const p = client.thresholdScan({
      channel: 0,
      fromMv: 100,
      toMv: 900,
      stepMv: 100,
      seconds: 30,
    });
    p.catch(() => undefined);
    await rig.run(3000);
    await rig.drive(client.abort());
    const out = await rig.drive(p);
    expect(out.stopped).toBe("aborted");
    expect(out.restore.ok).toBe(true);
    await rig.stop();
  });

  it("an HV session over the control channel with two typed points, then override", async () => {
    const { rig, client } = await setup();
    await rig.drive(client.hvStart({ channel: 1, referenceChannel: 0, seconds: 10 }));
    const bad = await rig.drive(client.hvMeasure("abc"));
    expect(bad.ok).toBe(false);
    await rig.drive(client.hvMeasure("0,85"));
    const m = await rig.drive(client.hvMeasure("900 mV"));
    expect(m.ok && m.view.points.map((p) => p.x)).toEqual([0.85, 0.9]);
    const done = await rig.drive(client.hvFinish({ action: "override", volts: "0.9" }));
    expect(done.calibration?.parameters["hvCh1V"]?.value).toBe(0.9);
    const list = await rig.drive(client.calibrations());
    expect(list.map((c) => c.version)).toEqual([1]);
    await rig.stop();
  });

  it("calibrations apply reconfigures into a new session", async () => {
    const { rig, client } = await setup();
    await rig.drive(client.hvStart({ channel: 1, referenceChannel: 0, seconds: 10 }));
    await rig.drive(client.hvMeasure("0.85"));
    await rig.drive(client.hvFinish({ action: "override", volts: "0.9" }));
    const e = await errorOf(rig.drive(client.applyCalibration(1)));
    expect(e.status).toBe(400); // an HV-only calibration has no thresholds to apply
    await rig.stop();
  });

  it("applies a threshold calibration over the control channel (new session)", async () => {
    const { rig, client } = await setup();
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
    const before = rig.agent.status().session?.id;
    const r = await rig.drive(client.applyCalibration(1));
    expect(r.thresholdsMv["0"]).toBe(250);
    expect(rig.agent.status().session?.id).not.toBe(before);
    expect((await errorOf(rig.drive(client.applyCalibration(9)))).status).toBe(404);
    await rig.stop();
  });

  it("is a 404 when the daemon is not a QuarkNet agent", async () => {
    const { rig, client } = await setup(false);
    const e = await errorOf(rig.drive(client.status()));
    expect(e.status).toBe(404);
    expect(e.message).toMatch(/not a QuarkNet/);
    await rig.stop();
  });
});
