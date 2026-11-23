import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTranscript } from "../capture/transcript.js";
import type { TranscriptEntry } from "../capture/transcript.js";
import { REPLY_IDLE_MS, ResponseCollector, classifyLine, decodeControl } from "./responses.js";
import type { QnLine, QnResponse } from "./responses.js";

function load(name: string): TranscriptEntry[] {
  return parseTranscript(
    readFileSync(new URL(`../../test-data/quarknet/${name}`, import.meta.url), "utf8"),
  );
}

const FILES = [
  "2026-11-23-leopard-events-3min.jsonl",
  "2026-11-23-leopard-help.jsonl",
  "2026-11-23-leopard-queries-cr.jsonl",
  "2026-11-23-leopard-rate-60s.jsonl",
];

/** Replays `in` entries through the classifier; the board's echo may be framed just before our `out`. */
function replay(entries: TranscriptEntry[]): { line: QnLine; text: string }[] {
  const result: { line: QnLine; text: string }[] = [];
  let last: string | null = null;
  entries.forEach((e, i) => {
    if (e.dir === "out") {
      last = e.text;
      return;
    }
    let cmd = last;
    const next = entries.slice(i + 1).find((x) => x.dir === "out");
    if (
      next &&
      next.text.trim().toLowerCase() === e.text.trim().toLowerCase() &&
      next.t - e.t <= 50
    ) {
      cmd = next.text;
    }
    result.push({ line: classifyLine(e.text, cmd), text: e.text });
  });
  return result;
}

function runCollector(entries: TranscriptEntry[]): { out: QnResponse[]; orphans: string[] } {
  const c = new ResponseCollector();
  const out: QnResponse[] = [];
  const orphans: string[] = [];
  for (const { line, text } of replay(entries)) {
    if (line.kind === "malformed" && !c.active) orphans.push(text);
    out.push(...c.feed(line));
  }
  out.push(...c.flushIdle());
  return { out, orphans };
}

function responseOf(text: string, last: string | null = null): QnResponse {
  const l = classifyLine(text, last);
  if (l.kind !== "response") throw new Error(`not a response: ${JSON.stringify(l)}`);
  return l.response;
}

describe("classifyLine", () => {
  it("parses DS scalers from the rate fixture", () => {
    const entries = load("2026-11-23-leopard-rate-60s.jsonl");
    const ds = entries.find((e) => e.dir === "in" && e.text.startsWith("DS S0="));
    const r = responseOf(ds?.text ?? "", "DS");
    expect(r).toMatchObject({ type: "scalers" });
    if (r.type !== "scalers") throw new Error("unreachable");
    expect(r.s[0]).toBe(2492);
    expect(r.s[1]).toBe(617);
    expect(r.s[4]).toBe(416);
    expect(r.cpldTime).toBe(0x7167bc42);
  });

  it("parses the unlabelled DS line without cpldTime", () => {
    const r = responseOf("DS 00000B3A 000002BD 00000000 00000000 000001D3");
    expect(r).toEqual({ type: "scalers", s: [2874, 701, 0, 0, 467] });
    expect(r).not.toHaveProperty("cpldTime");
  });

  it("parses the ST line from the rate fixture", () => {
    const st = load("2026-11-23-leopard-rate-60s.jsonl").find((e) => e.text.startsWith("ST "));
    const r = responseOf(st?.text ?? "");
    expect(r).toEqual({
      type: "status",
      pressureMbar: 985,
      temperatureC: 24.0,
      ppsDelayMs: 0,
      cpuVccMv: 3320,
      gpsUtc: "000942",
      gpsDate: "060180",
      gpsValid: false,
      satellites: 0,
      ppsTime: 0x7dcdd357,
      codeVersion: "1.12",
      serial: 7010,
      tmcRegs: 0x00040000,
      controlRegs: 0x000a7017,
    });
  });

  it("parses a valid-GPS status line with negative-free fields", () => {
    const r = responseOf(
      "ST 1008 +273 +086 3349 180022 021007 A  05 C5ED5FF1 106 6148 00171300 000A710F",
    );
    expect(r).toMatchObject({
      gpsValid: true,
      satellites: 5,
      temperatureC: 27.3,
      codeVersion: "1.06",
    });
  });

  it("parses the single-line replies", () => {
    expect(responseOf("TH TH=23.9", "TH")).toEqual({ type: "thermometer", temperatureC: 23.9 });
    expect(responseOf("TL L0=650 L1=925 L2=925 L3=20")).toEqual({
      type: "thresholds",
      mv: [650, 925, 925, 20],
    });
    expect(responseOf("DC C0=17 C1=70 C2=0A C3=00")).toEqual({
      type: "control",
      c: [0x17, 0x70, 0x0a, 0],
    });
    expect(responseOf("DT T0=00 T1=00 T2=04 T3=00")).toEqual({ type: "tmc", t: [0, 0, 4, 0] });
    expect(responseOf("TI 00 00:08:06.509")).toEqual({ type: "time", text: "00 00:08:06.509" });
    expect(responseOf("BA 1200")).toEqual({ type: "barometer", calibrationMv: 1200 });
  });

  it("classifies Syntax Err? as an error carrying the last command", () => {
    expect(classifyLine(" Syntax Err?", "H2")).toEqual({
      kind: "response",
      response: { type: "error", command: "H2", text: "Syntax Err?" },
    });
    expect(responseOf(" Syntax Err?")).toMatchObject({ type: "error", command: null });
  });

  it("classifies a 16-word line as event and an echo as echo", () => {
    const l = classifyLine(
      "3114D4E2 B2 00 00 00 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
      "DS",
    );
    expect(l.kind).toBe("event");
    expect(classifyLine("ds ", "DS")).toEqual({ kind: "echo", command: "DS" });
    expect(classifyLine("DS", null).kind).not.toBe("echo");
  });

  it("marks garbage and malformed numeric fields as malformed, never partial", () => {
    expect(classifyLine("garbage 12", null)).toMatchObject({ kind: "malformed" });
    expect(classifyLine("DS S0=0000ZZZZ S1=0 S2=0 S3=0 S4=0 S5=0", "DS")).toMatchObject({
      kind: "malformed",
    });
    expect(classifyLine("TL L0=650 L1=abc L2=925 L3=20", "TL")).toMatchObject({
      kind: "malformed",
    });
    expect(
      classifyLine(
        "ST 0985 +240 +000 3320 000942 060180 X 00 7DCDD357 112 7010 00040000 000A7017",
        null,
      ),
    ).toMatchObject({ kind: "malformed" });
    expect(classifyLine("ST 0985 +240", null)).toMatchObject({ kind: "malformed" });
    expect(classifyLine("TH TH=hot", null)).toMatchObject({ kind: "malformed" });
  });
});

describe("decodeControl", () => {
  it("decodes C0=17 C2=0A C3=00 as 2-fold, channels 0..2, 100 ns", () => {
    expect(decodeControl([0x17, 0x70, 0x0a, 0x00])).toMatchObject({
      fold: 2,
      channels: [0, 1, 2],
      gateNs: 100,
    });
  });
  it("uses C3 as 256 x 10 ns", () => {
    expect(decodeControl([0x3f, 0, 0, 1]).gateNs).toBe(2560);
    expect(decodeControl([0x3f, 0, 0, 1]).fold).toBe(4);
  });
});

describe("ResponseCollector", () => {
  it("collects DG text and a parsed gps record", () => {
    const { out } = runCollector(load("2026-11-23-leopard-queries-cr.jsonl"));
    const text = out.find((r) => r.type === "text" && r.command === "DG");
    expect(text).toBeDefined();
    if (text?.type !== "text") throw new Error("unreachable");
    expect(text.lines).toHaveLength(11);
    const gps = out.find((r) => r.type === "gps");
    expect(gps).toMatchObject({
      type: "gps",
      valid: false,
      satellites: 0,
      altitudeM: 2446.411,
      ppsDelayMs: 0,
      fpgaFreqHz: 25000000,
      dateTime: "06/01/80 00:07:38.000",
      latitudeText: "00:00.000000 S",
      longitudeText: "000:00.000000 W",
      latitude: 0,
      longitude: 0,
    });
  });

  it("parses coordinates into signed decimal degrees", () => {
    const c = new ResponseCollector();
    const feed = (t: string, last: string | null) => c.feed(classifyLine(t, last));
    feed("DG", "DG");
    for (const l of [
      " Date+Time: 01/02/26 10:00:00.000",
      " Status:    A (valid)",
      " Latitude:   19:30.000000 N",
      " Longitude: 099:15.000000 W",
      " Altitude:  2240.0m",
      " Sats used: 7",
    ])
      feed(l, "DG");
    const gps = c.flushIdle().find((r) => r.type === "gps");
    expect(gps).toMatchObject({ valid: true, satellites: 7, latitude: 19.5, longitude: -99.25 });
    if (gps?.type === "gps") {
      expect(gps.fpgaFreqHz).toBeUndefined();
      expect(gps.ppsDelayMs).toBeUndefined();
    }
  });

  it("joins BA with the following mBar line", () => {
    const { out } = runCollector(load("2026-11-23-leopard-queries-cr.jsonl"));
    expect(out).toContainEqual({ type: "barometer", calibrationMv: 1200, pressureMbar: 985.5 });
  });

  it("emits barometer without pressure when the mBar line never arrives", () => {
    const c = new ResponseCollector();
    c.feed(classifyLine("BA", "BA"));
    expect(c.feed(classifyLine("BA 1200", "BA"))).toEqual([]);
    const [r] = c.flushIdle();
    expect(r).toEqual({ type: "barometer", calibrationMv: 1200 });
    expect(r).not.toHaveProperty("pressureMbar");
  });

  it("collects V1, V2, V3 and the help pages as text", () => {
    const { out } = runCollector(load("2026-11-23-leopard-queries-cr.jsonl"));
    for (const cmd of ["V1", "V2", "V3"]) {
      const t = out.find((r) => r.type === "text" && r.command === cmd);
      expect(t, cmd).toBeDefined();
    }
    const help = runCollector(load("2026-11-23-leopard-help.jsonl")).out;
    for (const cmd of ["HS", "HT", "HB"]) {
      expect(
        help.find((r) => r.type === "text" && r.command === cmd),
        cmd,
      ).toBeDefined();
    }
  });

  it("ends a reply at the next echo and keeps event lines visible to the caller", () => {
    const c = new ResponseCollector();
    expect(c.feed(classifyLine("V1", "V1"))).toEqual([]);
    expect(c.feed(classifyLine(" Run Mode       : Off", "V1"))).toEqual([]);
    const ev = classifyLine(
      "3114D4E2 B2 00 00 00 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
      "V1",
    );
    expect(ev.kind).toBe("event");
    expect(c.feed(ev)).toEqual([{ type: "text", command: "V1", lines: [" Run Mode       : Off"] }]);
    expect(c.active).toBe(false);
    expect(c.feed(classifyLine("DS", "DS"))).toEqual([]);
  });

  it("flushIdle emits the pending reply once; REPLY_IDLE_MS is 300", () => {
    expect(REPLY_IDLE_MS).toBe(300);
    const c = new ResponseCollector();
    c.feed(classifyLine("HB", "HB"));
    c.feed(classifyLine(" BA      - Display", "HB"));
    expect(c.flushIdle()).toHaveLength(1);
    expect(c.flushIdle()).toEqual([]);
  });

  it("a new single-line response ends the open reply and is emitted after it", () => {
    const c = new ResponseCollector();
    c.feed(classifyLine("V1", "V1"));
    c.feed(classifyLine(" Run Mode       : Off", "V1"));
    const out = c.feed(classifyLine("TH TH=23.9", "TH"));
    expect(out.map((r) => r.type)).toEqual(["text", "thermometer"]);
  });
});

describe("LEOPARD capture", () => {
  it("classifies every line of the LEOPARD capture", () => {
    const orphanMalformed: string[] = [];
    let events = 0;
    for (const f of FILES) {
      const entries = load(f);
      const { orphans } = runCollector(entries);
      orphanMalformed.push(...orphans);
      events += replay(entries).filter((x) => x.line.kind === "event").length;
      // every malformed line is either absorbed by a collected reply or listed below
      for (const { line } of replay(entries)) {
        if (line.kind === "malformed") expect(line.reason.length).toBeGreaterThan(0);
      }
    }
    expect(events).toBeGreaterThanOrEqual(4334);
    expect(orphanMalformed).toEqual(EXPECTED_ORPHANS);
  });

  it("keeps every event line while multi-line replies are open", () => {
    const entries = load("2026-11-23-leopard-events-3min.jsonl");
    const kinds = replay(entries).filter((x) => x.line.kind === "event").length;
    expect(kinds).toBe(
      entries.filter((e) => e.dir === "in" && e.text.split(/\s+/).length === 16).length,
    );
  });
});

/**
 * Lines that arrive when no reply is open: the HS/HT help pages embed an `ST`/`DS` response pair and
 * example event lines, which end the open reply by design; their caption lines are then orphans. They
 * are help-page captions, not board data, and are classified `malformed` ("unrecognised line").
 */
const EXPECTED_ORPHANS: string[] = [
  "   mBar   | 1ppsDly |  GpsUTC   | GpsVld | 1ppsTime  | SerNum   |     Cntlregs",
  "       GpsDegC   CPU_Vcc     GpsDate   GpsSat#    CodeVer    TMCregs",
  "   Ch0Cnts  Ch1Cnts  Ch2Cnts  Ch3Cnts  TrigCnt",
  "|______|| ch0 | ch1 | ch2 | ch3 ||______| |________| |____|   |  |  |_1ppsDelay",
  "  Timer  RE-FE RE-FE RE-FE RE-FE 1pps Hex  GPS Time   Date    |  |_Status Flag",
  "40nS/cnt    1.25nS/cnt(5 bits)                        DMY     |_Satellites Used",
  "    View Mode 1 example",
  "ED608136 3100     0  3700     0  3976416186 132542.010 111007 A 05 0 +0060",
  "ED608137   2C     0     0     0  3976416186 132542.010 111007 A 05 0 +0060",
  "ED608137    0     0    32     0  3976416186 132542.010 111007 A 05 0 +0060",
  "  Timer   ch0   ch1   ch2   ch3  1pps Dec",
];

describe("setting acknowledgements (LEOPARD board, 2026-11-23)", () => {
  it.each([
    ["WC 00=13", "WC"],
    ["WC 02=0A", "WC"],
    ["WC 03=00", "WC"],
    ["ST Enabled, scalar data plus reset counters", "ST"],
  ])("%s is an ack, not malformed", (text, command) => {
    expect(classifyLine(text, null)).toEqual({
      kind: "response",
      response: { type: "ack", command, text },
    });
  });
});
