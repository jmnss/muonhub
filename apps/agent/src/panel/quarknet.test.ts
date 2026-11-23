import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryLogger } from "../log.js";
import { buildCalibration } from "../quarknet/calibration/result.js";
import { QuarkNetOps, type QnPanelOps } from "../quarknet/ops.js";
import { Reporter } from "../reporter.js";
import { startedRig, T0, type Rig } from "../testing/qn-rig.js";
import { QuarkNetPanel } from "./quarknet.js";
import { PanelServer } from "./server.js";

const TOKEN = "t".repeat(64);

interface Reply {
  status: number;
  text: string;
  headers: Record<string, string | string[] | undefined>;
}

let panel: PanelServer | null = null;
let rig: Rig | null = null;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(T0);
});
afterEach(async () => {
  await panel?.stop();
  panel = null;
  vi.useRealTimers();
});

interface Client {
  port: number;
  cookie: string;
  csrf: string;
  rig: Rig;
  ops: QnPanelOps;
  get(path: string, cookie?: string | null): Promise<Reply>;
  post(path: string, form: Record<string, string>, o?: PostOptions): Promise<Reply>;
}

interface PostOptions {
  csrf?: string | null;
  cookie?: string | null;
  origin?: string | null;
}

function http(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
          headers: res.headers,
        }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A panel on the virtual board, signed in with the access token like a browser would. */
async function setup(
  o: { maintenanceMode?: boolean; ops?: QnPanelOps; rig?: Rig } = {},
): Promise<Client> {
  const r = o.rig ?? (await startedRig({ io: true }));
  rig = r;
  const ops = o.ops ?? new QuarkNetOps(r.agent, { now: r.now });
  const qn = new QuarkNetPanel({
    ops,
    onCommand: (fn) => r.agent.onCommand((t) => fn(t)),
    maintenanceMode: () => o.maintenanceMode ?? false,
    now: r.now,
  });
  panel = new PanelServer({
    port: 0,
    token: TOKEN,
    reporter: new Reporter(memoryLogger()),
    status: () => r.agent.panelStatus(),
    outbox: { parked: () => [], retryAll: () => 0 },
    setup: null,
    quarknet: qn,
  });
  panel.start();
  for (let i = 0; i < 200 && panel.state !== "listening"; i++) {
    await new Promise<void>((res) => setImmediate(res));
  }
  const port = panel.port;
  const auth = await http(port, "GET", `/auth?token=${TOKEN}`, {
    host: `127.0.0.1:${String(port)}`,
  });
  const cookie = String(auth.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
  const host = `127.0.0.1:${String(port)}`;
  const get = (path: string, c: string | null = cookie): Promise<Reply> =>
    http(port, "GET", path, { host, ...(c === null ? {} : { cookie: c }) });
  const first = await get("/quarknet");
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(first.text)?.[1] ?? "";
  const post = (
    path: string,
    form: Record<string, string>,
    po: PostOptions = {},
  ): Promise<Reply> => {
    const c = po.cookie === undefined ? cookie : po.cookie;
    const t = po.csrf === undefined ? csrf : po.csrf;
    const origin = po.origin === undefined ? `http://${host}` : po.origin;
    const body = new URLSearchParams({
      ...(t === null ? {} : { csrf: t }),
      ...form,
    }).toString();
    return http(
      port,
      "POST",
      path,
      {
        host,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(Buffer.byteLength(body)),
        ...(c === null ? {} : { cookie: c }),
        ...(origin === null ? {} : { origin }),
      },
      body,
    );
  };
  return { port, cookie, csrf, rig: r, ops, get, post };
}

/** Advances simulated time until a request settles. */
async function waitFor<T>(c: Client, p: Promise<T>): Promise<T> {
  return c.rig.drive(p, 600_000, 100);
}

async function jobDone(c: Client, maxMs = 600_000): Promise<unknown> {
  for (let t = 0; t < maxMs; t += 1000) {
    await c.rig.run(1000);
    const r = await c.get("/quarknet/progress.json");
    const j = JSON.parse(r.text) as { job: { state: string } | null };
    if (j.job !== null && j.job.state !== "running") return j.job;
  }
  throw new Error("the job did not finish");
}

const markers = (html: string): number => (html.match(/class="pt"/g) ?? []).length;

describe("QuarkNet panel: authentication and CSRF", () => {
  it("every QuarkNet route needs the session; without it the panel answers as it always does", async () => {
    const c = await setup();
    for (const path of [
      "/quarknet",
      "/quarknet/scalers",
      "/quarknet/calibrate/threshold",
      "/quarknet/calibrate/hv",
      "/quarknet/calibrations",
      "/quarknet/progress.json",
    ]) {
      expect((await c.get(path, null)).status, path).toBe(401);
    }
    expect((await c.post("/quarknet/scalers", { seconds: "5" }, { cookie: null })).status).toBe(
      401,
    );
    await c.rig.stop();
  });

  it("every POST without a CSRF token or with a wrong one is 403, and nothing reaches the board", async () => {
    const c = await setup({ maintenanceMode: true });
    const before = c.rig.writes.length;
    const posts: [string, Record<string, string>][] = [
      ["/quarknet/scalers", { seconds: "5" }],
      [
        "/quarknet/calibrate/threshold",
        { channel: "0", fromMv: "100", toMv: "200", stepMv: "50", seconds: "5" },
      ],
      [
        "/quarknet/calibrate/hv",
        { action: "start", channel: "1", referenceChannel: "0", seconds: "5" },
      ],
      ["/quarknet/calibrations/apply", { version: "1" }],
      ["/quarknet/save-to-board", { confirm: "yes" }],
      ["/quarknet/abort", {}],
      ["/quarknet/console", { line: "DS" }],
    ];
    for (const [path, form] of posts) {
      expect((await c.post(path, form, { csrf: null })).status, `${path} without csrf`).toBe(403);
      expect(
        (await c.post(path, form, { csrf: "0".repeat(48) })).status,
        `${path} wrong csrf`,
      ).toBe(403);
    }
    expect(
      (await c.post("/quarknet/scalers", { seconds: "5" }, { origin: "http://evil.example" }))
        .status,
    ).toBe(403);
    expect(c.rig.writes.length).toBe(before);
    await c.rig.stop();
  });

  it("an unknown form field is refused", async () => {
    const c = await setup();
    const r = await c.post("/quarknet/scalers", { seconds: "5", extra: "x" });
    expect(r.status).toBe(400);
    expect(r.text).toContain("extra");
    await c.rig.stop();
  });
});

describe("QuarkNet panel: status page", () => {
  it("shows the session, configuration, clock, GPS, counters and the last calibration", async () => {
    const c = await setup();
    const r = await c.get("/quarknet");
    expect(r.status).toBe(200);
    for (const word of [
      "science",
      "Thresholds",
      "CPLD clock",
      "GPS",
      "gaps",
      "orphan",
      "Last calibration",
    ]) {
      expect(r.text.toLowerCase(), word).toContain(word.toLowerCase());
    }
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    await c.rig.stop();
  });
});

describe("QuarkNet panel: console (maintenance mode only)", () => {
  it("is a 404 when maintenanceMode is false, for the page and for the form", async () => {
    const c = await setup({ maintenanceMode: false });
    const before = c.rig.writes.length;
    expect((await c.get("/quarknet/console")).status).toBe(404);
    expect((await c.post("/quarknet/console", { line: "TL" })).status).toBe(404);
    expect(c.rig.writes.length).toBe(before);
    expect((await c.get("/quarknet")).text).not.toContain("/quarknet/console");
    await c.rig.stop();
  });

  it("works when maintenanceMode is true and shows the command and the reply", async () => {
    const c = await setup({ maintenanceMode: true });
    expect((await c.get("/quarknet/console")).status).toBe(200);
    const r = await waitFor(c, c.post("/quarknet/console", { line: "TL" }));
    expect(r.status).toBe(200);
    expect(r.text).toContain("&gt; TL");
    expect(r.text).toContain("thresholds");
    expect(c.rig.writes).toContain("TL");
    await c.rig.stop();
  });

  it("refuses CR/LF and control characters (400) without sending anything", async () => {
    const c = await setup({ maintenanceMode: true });
    const before = c.rig.writes.length;
    for (const line of ["TL\r\nDC", "TL\nDC", "TL\rDC", "TL\tDC", "TL\u0000"]) {
      const r = await c.post("/quarknet/console", { line });
      expect(r.status, JSON.stringify(line)).toBe(400);
    }
    expect(c.rig.writes.length).toBe(before);
    await c.rig.stop();
  });

  it("escapes what the board says and what was typed", async () => {
    const stub = {
      console: () =>
        Promise.resolve({
          line: "TL",
          response: { type: "text", lines: ['<script>alert("x")</script>'] },
          newSession: null,
          commands: ["TL"],
        }),
      status: () => Promise.resolve(rig?.agent.status()),
      calibrations: () => Promise.resolve([]),
      hvView: () => Promise.resolve(null),
    } as unknown as QnPanelOps;
    const r0 = await startedRig({ io: true });
    const c = await setup({ maintenanceMode: true, ops: stub, rig: r0 });
    const r = await c.post("/quarknet/console", { line: "TL" });
    expect(r.text).not.toContain("<script>");
    expect(r.text).toContain("&lt;script&gt;");
    const bad = await c.post("/quarknet/console", { line: "<script>x</script>" });
    expect(bad.text).not.toContain("<script>x");
    await r0.stop();
  });
});

describe("QuarkNet panel: status page", () => {
  it("says it could not read the calibrations instead of 'none stored'", async () => {
    const r0 = await startedRig({ io: true });
    const stub = {
      status: () => Promise.resolve(r0.agent.status()),
      calibrations: () => Promise.reject(new Error("database is locked")),
      hvView: () => Promise.resolve(null),
    } as unknown as QnPanelOps;
    const c = await setup({ ops: stub, rig: r0 });
    const page = await c.get("/quarknet");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Could not read the calibrations: database is locked");
    expect(page.text).not.toContain("none stored");
    await r0.stop();
  });
});

describe("QuarkNet panel: scalers", () => {
  it("measures one RB...DS point and shows hex and decimal, rate and sigma, accidentals", async () => {
    const c = await setup();
    const r = await c.post("/quarknet/scalers", { seconds: "5" });
    expect(r.status).toBe(303);
    await jobDone(c);
    const page = await c.get("/quarknet/scalers");
    for (const word of ["S4", "hex", "±", "accidental", "&gt; RB", "&gt; DS"]) {
      expect(page.text, word).toContain(word);
    }
    expect(page.text).toMatch(/[0-9A-F]{8}/);
    await c.rig.stop();
  });

  it("rejects seconds that are not a whole number in range (400)", async () => {
    const c = await setup();
    for (const seconds of ["abc", "0", "-5", "99999", "1.5", ""]) {
      expect((await c.post("/quarknet/scalers", { seconds })).status, seconds).toBe(400);
    }
    await c.rig.stop();
  });
});

describe("QuarkNet panel: threshold scan", () => {
  it("toMv below fromMv is a 400 with the message, and nothing is sent", async () => {
    const c = await setup();
    const before = c.rig.writes.length;
    const r = await c.post("/quarknet/calibrate/threshold", {
      channel: "0",
      fromMv: "500",
      toMv: "100",
      stepMv: "50",
      seconds: "5",
    });
    expect(r.status).toBe(400);
    expect(r.text).toContain("must not be below");
    expect(c.rig.writes.length).toBe(before);
    await c.rig.stop();
  });

  it("validates every field (channel, step, range, point count)", async () => {
    const c = await setup();
    const ok = { channel: "0", fromMv: "100", toMv: "200", stepMv: "50", seconds: "5" };
    for (const bad of [
      { channel: "4" },
      { channel: "x" },
      { stepMv: "0" },
      { stepMv: "1.5" },
      { toMv: "5000" },
      { fromMv: "-1" },
      { seconds: "0" },
      { fromMv: "0", toMv: "4095", stepMv: "1" },
    ]) {
      expect((await c.post("/quarknet/calibrate/threshold", { ...ok, ...bad })).status).toBe(400);
    }
    await c.rig.stop();
  });

  it("runs, reports progress as JSON, and the plot has one marker per measured point", async () => {
    const c = await setup();
    const r = await c.post("/quarknet/calibrate/threshold", {
      channel: "0",
      fromMv: "200",
      toMv: "400",
      stepMv: "100",
      seconds: "5",
    });
    expect(r.status).toBe(303);
    expect(r.headers["location"]).toBe("/quarknet/calibrate/threshold");
    expect((await c.get("/quarknet/calibrate/threshold")).text).toContain("Running since");
    const job = (await jobDone(c)) as { state: string; points: unknown[] };
    expect(job.state).toBe("done");
    expect(job.points).toHaveLength(3);
    const page = await c.get("/quarknet/calibrate/threshold");
    expect(page.text).toContain("<svg");
    expect(markers(page.text)).toBe(3);
    expect(page.text).toContain("&gt; TL 0 200");
    expect((page.text.match(/class="eb"/g) ?? []).length).toBe(3);
    await c.rig.stop();
  });
});

describe("QuarkNet panel: HV plateau", () => {
  const start = (c: Client, extra: Record<string, string> = {}): Promise<Reply> =>
    c.post("/quarknet/calibrate/hv", {
      action: "start",
      channel: "1",
      referenceChannel: "0",
      seconds: "5",
      ...extra,
    });

  it("shows the manual's instructions and the 300 mV box checked by default", async () => {
    const c = await setup();
    const page = await c.get("/quarknet/calibrate/hv");
    expect(page.text).toContain("0.7");
    expect(page.text).toContain("0.9");
    expect(page.text).toContain("power distribution box");
    expect(page.text).toMatch(/name="thresholds300"[^>]*checked/);
    expect(page.text).toContain("TL 4 300");
    await c.rig.stop();
  });

  it('a voltage like "abc" re-renders the form with the parser message and sends nothing', async () => {
    const c = await setup();
    expect((await start(c)).status).toBe(303);
    const before = c.rig.writes.length;
    const r = await c.post("/quarknet/calibrate/hv", { action: "measure", voltage: "abc" });
    expect(r.status).toBe(400);
    expect(r.text).toContain("is not a voltage I can read");
    expect(r.text).toContain('name="voltage"');
    expect(c.rig.writes.length).toBe(before);
    await c.rig.stop();
  });

  it("escapes a hostile voltage input", async () => {
    const c = await setup();
    await start(c);
    const r = await c.post("/quarknet/calibrate/hv", {
      action: "measure",
      voltage: "<script>alert(1)</script>",
    });
    expect(r.status).toBe(400);
    expect(r.text).not.toContain("<script>alert");
    expect(r.text).toContain("&lt;script&gt;");
    await c.rig.stop();
  });

  it("measures points, plots one marker per point for both series, undoes the last one", async () => {
    const c = await setup();
    await start(c);
    for (const v of ["0.8", "0,9"]) {
      const r = await c.post("/quarknet/calibrate/hv", { action: "measure", voltage: v });
      expect(r.status).toBe(303);
      await jobDone(c);
    }
    let page = await c.get("/quarknet/calibrate/hv");
    // coincidences and the singles of the tested channel: two series, two points each
    expect(markers(page.text)).toBe(4);
    expect(page.text).toContain("&gt; RB");
    await c.post("/quarknet/calibrate/hv", { action: "undo" });
    page = await c.get("/quarknet/calibrate/hv");
    expect(markers(page.text)).toBe(2);
    await c.rig.stop();
  });

  it("the thresholds box sets TL 300 on the calibration session, and unchecked it does not", async () => {
    const withBox = await setup();
    await start(withBox, { thresholds300: "on" });
    await withBox.post("/quarknet/calibrate/hv", { action: "measure", voltage: "0.8" });
    await jobDone(withBox);
    expect(withBox.rig.writes).toContain("TL 1 300");
    await withBox.rig.stop();
    await panel?.stop();

    const without = await setup();
    await start(without);
    await without.post("/quarknet/calibrate/hv", { action: "measure", voltage: "0.8" });
    await jobDone(without);
    expect(without.rig.writes).not.toContain("TL 1 300");
    await without.rig.stop();
  });

  it("override saves a calibration with a typed voltage; a bad one is refused; SA 1 is never sent", async () => {
    const c = await setup();
    await start(c);
    await c.post("/quarknet/calibrate/hv", { action: "measure", voltage: "0.8" });
    await jobDone(c);
    const bad = await c.post("/quarknet/calibrate/hv", { action: "override", volts: "zzz" });
    expect(bad.status).toBe(400);
    const ok = await waitFor(
      c,
      c.post("/quarknet/calibrate/hv", { action: "override", volts: "0.85 V" }),
    );
    expect(ok.status).toBe(303);
    const saved = c.rig.qn.listCalibrations("qn-test");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.parameters["hvCh1V"]?.value).toBeCloseTo(0.85);
    expect(c.rig.writes).not.toContain("SA 1");
    await c.rig.stop();
  });

  it("discard saves nothing", async () => {
    const c = await setup();
    await start(c);
    await c.post("/quarknet/calibrate/hv", { action: "discard" });
    expect(c.rig.qn.listCalibrations("qn-test")).toHaveLength(0);
    expect((await c.get("/quarknet/calibrate/hv")).text).toContain('value="start"');
    await c.rig.stop();
  });

  it("refuses an action outside the allow-list and bad channels", async () => {
    const c = await setup();
    expect((await c.post("/quarknet/calibrate/hv", { action: "SA 1" })).status).toBe(400);
    expect((await start(c, { channel: "0" })).status).toBe(400); // same as the reference
    expect((await start(c, { channel: "9" })).status).toBe(400);
    await c.rig.stop();
  });
});

describe("QuarkNet panel: save to board (SA 1)", () => {
  it("the first POST only asks for confirmation; SA 1 goes out only with the explicit confirm", async () => {
    const c = await setup();
    const ask = await c.post("/quarknet/save-to-board", {});
    expect(ask.status).toBe(200);
    expect(ask.text).toContain('name="confirm"');
    expect(c.rig.writes).not.toContain("SA 1");
    const wrong = await c.post("/quarknet/save-to-board", { confirm: "maybe" });
    expect(wrong.status).toBe(400);
    expect(c.rig.writes).not.toContain("SA 1");
    const done = await waitFor(c, c.post("/quarknet/save-to-board", { confirm: "yes" }));
    expect(done.status).toBe(200);
    expect(done.text).toContain("&gt; SA 1");
    expect(c.rig.writes.filter((w) => w === "SA 1")).toHaveLength(1);
    await c.rig.stop();
  });

  it("no calibration page or action sends SA 1 on its own", async () => {
    const c = await setup();
    for (const p of ["/quarknet", "/quarknet/calibrate/hv", "/quarknet/calibrations"])
      await c.get(p);
    await c.post("/quarknet/scalers", { seconds: "5" });
    await jobDone(c);
    expect(c.rig.writes).not.toContain("SA 1");
    await c.rig.stop();
  });
});

describe("QuarkNet panel: calibrations", () => {
  function seed(c: Client): void {
    for (const [version, mv] of [
      [1, 350],
      [2, 450],
    ] as const) {
      c.rig.qn.saveCalibration(
        buildCalibration({
          deviceId: "qn-test",
          version,
          authorUid: "localoperator",
          createdAt: T0 + version,
          choices: [
            { kind: "threshold", channel: 0, value: mv, origin: "manual" },
            { kind: "hv", channel: 1, value: 0.8 + version / 100, origin: "manual" },
          ],
        }),
        { kind: "threshold", points: [], suggestion: null },
      );
    }
  }

  it("lists versions and compares two side by side", async () => {
    const c = await setup();
    seed(c);
    const list = await c.get("/quarknet/calibrations");
    expect(list.text).toContain("thresholdCh0Mv");
    const cmp = await c.get("/quarknet/calibrations?a=1&b=2");
    expect(cmp.text).toContain("350");
    expect(cmp.text).toContain("450");
    expect(cmp.text).toContain("Version 1");
    expect((await c.get("/quarknet/calibrations?a=x&b=2")).status).toBe(400);
    await c.rig.stop();
  });

  it("apply reconfigures: a new session starts with the calibration's thresholds", async () => {
    const c = await setup();
    seed(c);
    const before = c.rig.agent.status().session?.id;
    const r = await waitFor(c, c.post("/quarknet/calibrations/apply", { version: "2" }));
    expect(r.status).toBe(200);
    const after = c.rig.agent.status().session;
    expect(after?.id).not.toBe(before);
    expect(after?.config.thresholdsMv["0"]).toBe(450);
    expect(r.text).toContain("new session");
    expect((await c.post("/quarknet/calibrations/apply", { version: "99" })).status).toBe(404);
    expect((await c.post("/quarknet/calibrations/apply", { version: "-1" })).status).toBe(400);
    await c.rig.stop();
  });
});
