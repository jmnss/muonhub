import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTranscript } from "../capture/transcript.js";
import { TriggerAssembler, spanTicksForGate } from "./assembler.js";
import type { AssembledTrigger } from "./assembler.js";
import { CpldClock, measureCpldHz } from "./clock.js";
import { eventGpsTimeMs } from "./gps-time.js";
import { DECODER_VERSION, decodeEventLine } from "./words.js";
import type { EventWords } from "./words.js";

const TAIL = "30EAFC57 001435.008 060180 V 00 0 +0042";
const line = (trigger: string, edges: string, tail = TAIL): string => `${trigger} ${edges} ${tail}`;
const dec = (text: string): EventWords => {
  const w = decodeEventLine(text);
  if (!w) throw new Error(`test line did not decode: ${text}`);
  return w;
};

// Real lines from the LEOPARD capture of 2026-11-23 (one trigger over three lines).
const REAL = [
  "3114D4E2 B2 00 00 00 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
  "3114D4E2 00 00 3A 00 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
  "3114D4E3 00 26 00 23 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
];

describe("decodeEventLine", () => {
  it("decodes a real LEOPARD line", () => {
    expect(decodeEventLine(REAL[0] as string)).toEqual({
      trigger: 0x3114d4e2,
      edges: [0xb2, 0, 0, 0, 0, 0, 0, 0],
      pps: 0x30eafc57,
      gpsTime: "001435.008",
      gpsDate: "060180",
      gpsValid: false,
      satellites: 0,
      status: 0,
      fifoFull: false,
      ppsOutOfTolerance: false,
      ppsDelayMs: 42,
    });
  });
  it("decodes a valid GPS line with negative delay and a multi-digit status", () => {
    const w = dec("80EE0049 80 00 00 00 00 00 00 00 7EB7491F 202133.242 080803 A 04 2 -389");
    expect(w.trigger).toBe(0x80ee0049);
    expect(w.edges[0]).toBe(0x80);
    expect(w.gpsValid).toBe(true);
    expect(w.satellites).toBe(4);
    expect(w.status).toBe(2);
    expect(w.ppsDelayMs).toBe(-389);
    expect(
      dec(line("00000001", "A1 00 00 00 00 00 00 00", "00000000 000000.000 010100 V 00 1F +0000"))
        .status,
    ).toBe(0x1f);
  });
  it("returns null for anything but 16 well-formed words", () => {
    const ok = REAL[0] as string;
    expect(decodeEventLine(`${ok} 00`)).toBeNull();
    expect(decodeEventLine(ok.split(" ").slice(0, 15).join(" "))).toBeNull();
    expect(decodeEventLine(ok.replace("3114D4E2", "3114D4EZ"))).toBeNull();
    expect(decodeEventLine(ok.replace("B2", "B"))).toBeNull();
    expect(decodeEventLine(ok.replace(" V ", " X "))).toBeNull();
    expect(decodeEventLine(ok.replace("+0042", "0042"))).toBeNull();
    expect(decodeEventLine("")).toBeNull();
    expect(decodeEventLine("DS")).toBeNull();
  });
});

describe("status flags and help examples", () => {
  const tail = "DE1C993A 132532.010 111007 A 05";
  it("names the firmware's status bits", () => {
    const f = (s: string) => dec(`DE799F14 BB 00 00 00 00 00 00 00 ${tail} ${s} +0060`);
    expect(f("0")).toMatchObject({ status: 0, fifoFull: false, ppsOutOfTolerance: false });
    expect(f("2")).toMatchObject({ fifoFull: true, ppsOutOfTolerance: false });
    expect(f("8")).toMatchObject({ fifoFull: false, ppsOutOfTolerance: true });
    expect(f("A")).toMatchObject({ status: 10, fifoFull: true, ppsOutOfTolerance: true });
  });
  it("View Mode 1 decimal lines are not event lines", () => {
    expect(
      decodeEventLine("ED608136 3100     0  3700     0  3976416186 132542.010 111007 A 05 0 +0060"),
    ).toBeNull();
    expect(decodeEventLine("  Timer   ch0   ch1   ch2   ch3  1pps Dec")).toBeNull();
  });
  it("times the GPS-valid example from the board's HT help", () => {
    const lines = [
      "DE799F14 BB 00 00 00 00 00 00 00 DE1C993A 132532.010 111007 A 05 0 +0060",
      "DE799F15 00 00 00 00 21 00 00 00 DE1C993A 132532.010 111007 A 05 0 +0060",
      "DE799F15 00 35 00 00 00 00 00 00 DE1C993A 132532.010 111007 A 05 0 +0060",
      "DE799F15 00 00 00 00 00 3C 00 00 DE1C993A 132532.010 111007 A 05 0 +0060",
    ];
    const words = lines.map(dec);
    const a = new TriggerAssembler();
    for (const w of words) a.push(w, 40);
    const [t] = a.flush();
    expect(t?.lines).toBe(4);
    expect(t?.channels.map((c) => c.channel)).toEqual([0, 2]);
    const expected =
      Date.UTC(2007, 9, 11, 13, 25, 32) + (((0xde799f14 - 0xde1c993a) >>> 0) / 25_000_000) * 1000;
    expect(eventGpsTimeMs(words[0] as EventWords, 25_000_000)).toBeCloseTo(expected, 6);
    expect(eventGpsTimeMs(words[0] as EventWords, null)).toBeNull();
  });
});

describe("TriggerAssembler", () => {
  it("assembles a real three-line trigger with edge times and ToT", () => {
    const a = new TriggerAssembler();
    for (const l of REAL) expect(a.push(dec(l), 40)).toEqual([]);
    const [t, ...rest] = a.flush();
    expect(rest).toEqual([]);
    expect(t?.lines).toBe(3);
    expect(t?.trigger).toBe(0x3114d4e2);
    expect(t?.multiplicity).toBe(2);
    expect(t?.initialising).toBe(false);
    const [c0, c1] = t?.channels ?? [];
    expect(c0?.channel).toBe(0);
    expect(c0?.reNs).toBeCloseTo(0x12 * 1.25, 9); // 22.5 ns
    expect(c0?.feNs).toBeCloseTo(40 + 6 * 1.25, 9); // next tick + 6 bins
    expect(c0?.totNs).toBeCloseTo(25, 9);
    expect(c1?.channel).toBe(1);
    expect(c1?.totNs).toBeCloseTo(40 + 3 * 1.25 - 0x1a * 1.25, 9);
  });
  it("starts a new trigger at RE0 bit 7 and emits the previous one", () => {
    const a = new TriggerAssembler();
    const lines = [
      ...REAL,
      "31543604 A1 00 00 00 00 00 00 00 30EAFC57 001435.008 060180 V 00 0 +0042",
    ];
    const out = lines.flatMap((l) => a.push(dec(l), 40));
    expect(out).toHaveLength(1);
    expect(out[0]?.lines).toBe(3);
    const last = a.flush();
    expect(last).toHaveLength(1);
    expect(last[0]?.trigger).toBe(0x31543604);
    expect(last[0]?.multiplicity).toBe(1);
    expect(a.flush()).toEqual([]);
  });
  it("ignores edges without the valid bit", () => {
    const a = new TriggerAssembler();
    a.push(dec(line("00000100", "9F 00 00 00 00 00 00 00")), 40); // bit 7 set, bit 5 clear
    const [t] = a.flush();
    expect(t?.multiplicity).toBe(0);
    expect(t?.channels).toEqual([]);
  });
  it("leaves edge times undefined while the tick is unknown", () => {
    const a = new TriggerAssembler();
    a.push(dec(REAL[0] as string), null);
    const [t] = a.flush();
    expect(t?.multiplicity).toBe(1);
    expect(t?.channels[0]?.reNs).toBeUndefined();
  });
  it("counter reset is not a rollover: a wrap across a line join is positive", () => {
    const a = new TriggerAssembler();
    a.push(dec(line("FFFFFFF0", "A0 00 00 00 00 00 00 00")), 40);
    a.push(dec(line("00000010", "00 20 00 00 00 00 00 00")), 40);
    const [t] = a.flush();
    expect(t?.channels[0]?.feNs).toBeCloseTo(0x20 * 40, 9);
  });
  it("a trigger word of 00000000 is initialising", () => {
    const a = new TriggerAssembler();
    a.push(dec(line("00000000", "A0 00 00 00 00 00 00 00")), 40);
    expect(a.flush()[0]?.initialising).toBe(true);
  });
  it("counts and keeps continuation lines that have no open trigger", () => {
    const a = new TriggerAssembler();
    expect(a.orphanLines).toBe(0);
    expect(a.push(dec(REAL[1] as string), 40)).toEqual([]);
    expect(a.flush()).toEqual([]);
    expect(a.orphanLines).toBe(1);
    expect(a.takeOrphans().map((w) => w.trigger)).toEqual([0x3114d4e2]);
    expect(a.takeOrphans()).toEqual([]);
  });
  it("a continuation far from the first line is an orphan, not part of the trigger", () => {
    const a = new TriggerAssembler();
    a.push(dec(line("00001000", "A0 00 00 00 00 00 00 00")), 40);
    a.push(dec(line("00001001", "00 20 00 00 00 00 00 00")), 40);
    a.push(dec(line("00007000", "00 00 00 00 00 00 00 00")), 40);
    const [t] = a.flush();
    expect(t?.lines).toBe(2);
    expect(a.orphanLines).toBe(1);
    expect(a.takeOrphans()).toHaveLength(1);
  });
  it("the continuation window follows the gate width (spanTicksForGate)", () => {
    expect(spanTicksForGate(10)).toBe(64); // 100 ns gate: the default window
    expect(spanTicksForGate(0xffff)).toBeGreaterThanOrEqual(Math.ceil((0xffff * 10) / 40));
    const a = new TriggerAssembler();
    a.setMaxSpanTicks(spanTicksForGate(4000)); // 40 us gate
    a.push(dec(line("00001000", "A0 00 00 00 00 00 00 00")), 40);
    a.push(dec(line("00001000", "00 20 00 00 00 00 00 00")), 40);
    a.push(dec(line("00001300", "00 00 00 00 00 00 00 00")), 40); // 768 ticks = 30.7 us later
    const [t] = a.flush();
    expect(t?.lines).toBe(3);
    expect(a.orphanLines).toBe(0);
  });
  it("markMalformed closes the open trigger as truncated so later lines are orphans", () => {
    const a = new TriggerAssembler();
    a.push(dec(line("00001000", "A0 00 00 00 00 00 00 00")), 40);
    const [t, ...rest] = a.markMalformed();
    expect(rest).toEqual([]);
    expect(t?.truncated).toBe(true);
    a.push(dec(line("00001001", "00 20 00 00 00 00 00 00")), 40);
    expect(a.orphanLines).toBe(1);
    expect(a.flush()).toEqual([]);
    expect(a.markMalformed()).toEqual([]);
  });
  it("a normally closed trigger is not truncated", () => {
    const a = new TriggerAssembler();
    for (const l of REAL) a.push(dec(l), 40);
    expect(a.flush()[0]?.truncated).toBe(false);
  });
});

describe("CpldClock", () => {
  it("measures 25 MHz from consecutive distinct 1PPS words", () => {
    const c = new CpldClock();
    c.observe(1000, 0);
    expect(c.hz).toBeNull();
    c.observe(1000, 400); // unchanged word: ignored
    c.observe(1000 + 25_000_000, 1000);
    expect(c.hz).toBe(25_000_000);
    expect(c.tickNs).toBe(40);
  });
  it("handles wrap modulo 2^32 and missed seconds (host gap bounds the count)", () => {
    const c = new CpldClock();
    c.observe(0xffffff00, 0);
    c.observe((0xffffff00 + 25_000_000) >>> 0, 1000);
    expect(c.hz).toBe(25_000_000);
    c.observe((0xffffff00 + 75_000_000) >>> 0, 3000); // two seconds missed
    expect(c.hz).toBe(25_000_000);
  });
  it("a jump outside +-5 % resets to null until two consistent seconds follow", () => {
    const c = new CpldClock();
    c.observe(0, 0);
    c.observe(25_000_000, 1000);
    c.observe(25_000_000 + 30_000_000, 2000);
    expect(c.hz).toBeNull();
    c.observe(55_000_000 + 25_000_000, 3000);
    expect(c.hz).toBeNull();
    c.observe(80_000_000 + 25_000_000, 4000);
    expect(c.hz).toBe(25_000_000);
  });
  it("a counter reset is not accepted as a long gap", () => {
    const c = new CpldClock();
    c.observe(0x30eafc57, 0);
    c.observe(0x00001000, 1000); // delta 3474265001
    expect(c.hz).toBeNull();
  });
  it("a clock at twice nominal is rejected", () => {
    const c = new CpldClock();
    c.observe(0, 0);
    c.observe(50_000_000, 1000);
    expect(c.hz).toBeNull();
  });
  it("a gap of more than 3 host seconds is not a measurement, and keeps the last value", () => {
    const c = new CpldClock();
    c.observe(0, 0);
    c.observe(25_000_000, 1000);
    expect(c.hz).toBe(25_000_000);
    c.observe(25_000_000 + 250_000_000, 11_000);
    expect(c.hz).toBe(25_000_000);
    c.observe(25_000_000 + 275_000_000, 12_000);
    expect(c.hz).toBe(25_000_000);
  });
  it("two events 0.4 s apart across one 1PPS tick are one second, not a reset", () => {
    const c = new CpldClock();
    c.observe(0, 0);
    c.observe(25_000_000, 1000);
    expect(c.hz).toBe(25_000_000);
    // an event late in second k, then one early in second k+1: host gap 0.4 s, one tick apart
    c.observe(50_000_000, 1900);
    c.observe(75_000_000, 2300);
    expect(c.hz).toBe(25_000_000);
  });
  it("stays measured at low trigger rates (Poisson 0.5 Hz on a 25 MHz board)", () => {
    let state = 99;
    const uniform = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state + 0.5) / 2 ** 32;
    };
    const c = new CpldClock();
    let t = 0;
    let observed = 0;
    let unmeasured = 0;
    for (let i = 0; i < 2000; i++) {
      t += -Math.log(uniform()) * 2000; // ms, mean 2 s
      const k = Math.floor(t / 1000); // last 1PPS tick before the event
      const jitter = uniform() * 30; // USB delivery delay, ms
      c.observe((k * 25_000_000) >>> 0, t + jitter);
      observed++;
      if (observed > 20 && c.hz === null) unmeasured++;
    }
    expect(unmeasured / observed).toBeLessThan(0.02);
  });
  it("measureCpldHz on the real 1PPS words of the LEOPARD capture", () => {
    const entries = parseTranscript(
      readFileSync(
        new URL("../../test-data/quarknet/2026-11-23-leopard-events-3min.jsonl", import.meta.url),
        "utf8",
      ),
    );
    const samples = entries.flatMap((e) => {
      const w = e.dir === "in" ? decodeEventLine(e.text) : null;
      return w ? [{ pps: w.pps, hostMs: e.t }] : [];
    });
    expect(measureCpldHz(samples)).toBe(25_000_000);
  });
});

describe("eventGpsTimeMs", () => {
  it("is null when the GPS is invalid", () => {
    expect(eventGpsTimeMs(dec(REAL[0] as string), 25_000_000)).toBeNull();
  });
  it("is null without a clock measurement or while initialising", () => {
    const valid = "00000000 A0 00 00 00 00 00 00 00 00000000 120124.850 070625 A 08 0 +0150";
    expect(eventGpsTimeMs({ ...dec(valid), trigger: 5, pps: 5 }, null)).toBeNull();
    expect(eventGpsTimeMs(dec(valid), 25_000_000)).toBeNull();
  });
  it("Appendix D example: GPS 120124.850 with delay +150 is second 12:01:25", () => {
    const w = dec("00001000 A0 00 00 00 00 00 00 00 00001000 120124.850 070625 A 08 0 +0150");
    expect(eventGpsTimeMs(w, 25_000_000)).toBe(Date.UTC(2025, 5, 7, 12, 1, 25));
  });
  it("adds the CPLD ticks since the 1PPS and crosses midnight", () => {
    const w = dec("0000F000 A0 00 00 00 00 00 00 00 00001000 235959.900 311225 A 08 0 +0200");
    const ticks = 0xf000 - 0x1000;
    expect(eventGpsTimeMs(w, 25_000_000)).toBeCloseTo(
      Date.UTC(2026, 0, 1, 0, 0, 0) + (ticks / 25_000_000) * 1000,
      6,
    );
  });
});

describe("eventGpsTimeMs plausibility", () => {
  it("is null when trigger - pps is 1.05 s of ticks or more", () => {
    const ok = "0000F000 A0 00 00 00 00 00 00 00 00001000 235959.900 311225 A 08 0 +0200";
    expect(eventGpsTimeMs(dec(ok), 25_000_000)).not.toBeNull();
    const far = "2A000000 A0 00 00 00 00 00 00 00 00001000 235959.900 311225 A 08 0 +0200"; // ~1.1 s
    expect(eventGpsTimeMs(dec(far), 25_000_000)).toBeNull();
  });
  it("is null when the 1PPS is out of tolerance (status 0x8)", () => {
    const l = (s: string) =>
      `0000F000 A0 00 00 00 00 00 00 00 00001000 235959.900 311225 A 08 ${s} +0200`;
    expect(eventGpsTimeMs(dec(l("0")), 25_000_000)).not.toBeNull();
    expect(eventGpsTimeMs(dec(l("8")), 25_000_000)).toBeNull();
  });
});

describe("DECODER_VERSION", () => {
  it("is 1", () => {
    expect(DECODER_VERSION).toBe(1);
  });
});

describe("LEOPARD capture 2026-11-23", () => {
  it("decodes every event line of the LEOPARD capture", () => {
    const entries = parseTranscript(
      readFileSync(
        new URL("../../test-data/quarknet/2026-11-23-leopard-events-3min.jsonl", import.meta.url),
        "utf8",
      ),
    ).filter((e) => e.dir === "in");
    const sixteen = entries.filter((e) => e.text.trim().split(/\s+/).length === 16);
    expect(sixteen).toHaveLength(4334);
    const clock = new CpldClock();
    const asm = new TriggerAssembler();
    const triggers: AssembledTrigger[] = [];
    for (const e of sixteen) {
      const w = decodeEventLine(e.text);
      expect(w, e.text).not.toBeNull();
      if (!w) continue;
      clock.observe(w.pps, e.t);
      expect(eventGpsTimeMs(w, clock.hz)).toBeNull(); // GPS is invalid in this capture
      triggers.push(...asm.push(w, clock.tickNs));
    }
    triggers.push(...asm.flush());
    expect(triggers).toHaveLength(1272);
    expect(triggers.reduce((n, t) => n + t.lines, 0)).toBe(4334);
    expect(clock.hz).toBeCloseTo(25_000_000, -4);
    expect(asm.orphanLines).toBe(0);
    // Observed on this capture: every trigger is a 2-fold coincidence of channels 0 and 1.
    const mult2 = triggers.filter((t) => t.multiplicity >= 2).length / triggers.length;
    expect(mult2).toBeGreaterThanOrEqual(0.99);
    expect(triggers.filter((t) => t.initialising)).toHaveLength(0);
  });
});
