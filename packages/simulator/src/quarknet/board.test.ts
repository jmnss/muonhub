import { describe, expect, it } from "vitest";
import { SYNTHETIC_COMMENT } from "../line-source.js";
import {
  createVirtualQuarkNet,
  quarkNetRates,
  type VirtualQuarkNet,
  type VirtualQuarkNetOptions,
} from "./board.js";

interface Rig {
  board: VirtualQuarkNet;
  advance(ms: number): void;
}

function rig(o: Partial<VirtualQuarkNetOptions> = {}): Rig {
  let now = 1_700_000_000_000;
  const board = createVirtualQuarkNet({ seed: 7, nowMs: () => now, ...o });
  board.drainLines(); // drops the synthetic comment
  return {
    board,
    advance: (ms) => {
      now += ms;
    },
  };
}

async function cmd(r: Rig, text: string): Promise<string[]> {
  await r.board.write(`${text}\r`);
  return r.board.drainLines();
}

const WORD = /^[0-9A-F]{8}$/;
const EVENT =
  /^[0-9A-F]{8}( [0-9A-F]{2}){8} [0-9A-F]{8} \d{6}\.\d{3} \d{6} [AV] \d{2} [0-9A-F] [+-]\d{4}$/;
const isEvent = (l: string): boolean => EVENT.test(l);
const isTriggerStart = (l: string): boolean =>
  isEvent(l) && (parseInt(l.slice(9, 11), 16) & 0x80) !== 0;

describe("virtual QuarkNet board: framing and grammar", () => {
  it("the first line is the synthetic comment and the board is flagged synthetic", async () => {
    const board = createVirtualQuarkNet({ seed: 1, nowMs: () => 0 });
    expect(board.synthetic).toBe(true);
    const it = board[Symbol.asyncIterator]();
    const first = await it.next();
    expect(new TextDecoder().decode(first.value?.bytes)).toBe(`${SYNTHETIC_COMMENT}\r\n`);
    await board.close();
  });

  it("DS echoes the command, then replies in the exact observed format", async () => {
    const r = rig();
    r.advance(30_000);
    const out = await cmd(r, "DS");
    expect(out).toHaveLength(2);
    expect(out[0]).toBe("DS");
    expect(out[1]).toMatch(
      /^DS S0=[0-9A-F]{8} S1=[0-9A-F]{8} S2=[0-9A-F]{8} S3=[0-9A-F]{8} S4=[0-9A-F]{8} S5=[0-9A-F]{8}$/,
    );
  });

  it("a LF before a command makes it answer Syntax Err?", async () => {
    const r = rig();
    r.board.drainLines();
    await r.board.write("DS\r\nDC\r\nDS\r");
    const out = r.board.drainLines();
    expect(out[0]).toBe("DS");
    expect(out[1]).toMatch(/^DS S0=/);
    expect(out.slice(2)).toEqual(["DC", " Syntax Err?", "DS", " Syntax Err?"]);
    expect(await cmd(r, "DC")).toEqual(["DC", "DC C0=17 C1=70 C2=0A C3=00"]);
  });

  it("unknown commands, including H2, answer Syntax Err?", async () => {
    const r = rig();
    expect(await cmd(r, "H2")).toEqual(["H2", " Syntax Err?"]);
    expect(await cmd(r, "ZZ 1")).toEqual(["ZZ 1", " Syntax Err?"]);
  });

  it("answers the query commands with the observed single-line formats", async () => {
    const r = rig();
    expect(await cmd(r, "TL")).toEqual(["TL", "TL L0=650 L1=925 L2=925 L3=20"]);
    expect(await cmd(r, "DT")).toEqual(["DT", "DT T0=00 T1=00 T2=04 T3=00"]);
    expect(await cmd(r, "TH")).toEqual(["TH", "TH TH=23.9"]);
    const ba = await cmd(r, "BA");
    expect(ba).toHaveLength(4);
    expect(ba[1]).toBe("BA 1200");
    expect(ba[2]).toBe(" Adjust this count 1200 to calibrate sensor in mBar.");
    expect(ba[3]).toBe(" mBar now reads  = 985.5  (use cmd 'SA' when done)");
    r.advance(486_509);
    expect(await cmd(r, "TI")).toEqual(["TI", "TI 00 00:08:06.509"]);
    expect(await cmd(r, "SA 1")).toEqual(["SA 1"]);
  });

  it("DG is an 11-line block with zeroed coordinates, valid or invalid per option", async () => {
    const bad = await cmd(rig(), "DG");
    expect(bad).toHaveLength(12);
    expect(bad[1]).toMatch(/^ Date\+Time: 06\/01\/80 00:00:00\.000$/);
    expect(bad[2]).toBe(" Status:    V (invalid)");
    expect(bad[4]).toBe(" Latitude:   00:00.000000 S");
    expect(bad[5]).toBe(" Longitude: 000:00.000000 W");
    expect(bad[7]).toBe(" Sats used: 0");
    expect(bad[10]).toBe(" FPGA freq: 25000000 Hz        (Cmd V3, freq history)");
    const good = await cmd(rig({ gpsValid: true }), "DG");
    expect(good[2]).toBe(" Status:    A (valid)");
    expect(good[3]).toBe(" PosFix#:   1");
    expect(good[7]).toBe(" Sats used: 5");
  });

  it("V1 reports the state: run mode, enabled channels, fold, gate, thresholds", async () => {
    const r = rig();
    let v1 = await cmd(r, "V1");
    expect(v1).toContain(" Run Mode       : Off         CE (cnt enable), CD (cnt disable)");
    expect(v1).toContain(" Ch(s) Enabled  : 2,1,0     Cmd DC  Reg C0 using (bits 3-0)");
    expect(v1).toContain(" Coincidence 1-4: 2-Fold      Cmd DC  Reg C0 using (bits 5,4)");
    expect(v1).toContain(
      " Gate Width     :   100 nS    Cmd DC  Reg C2=LowByte Reg C3=HighByte 10nS/cnt",
    );
    expect(v1).toContain(" Ch1 Threshold  : 0.925 vlts");
    await cmd(r, "CE");
    await cmd(r, "TL 0 700");
    await cmd(r, "WC 0 13");
    await cmd(r, "WC 2 14");
    v1 = await cmd(r, "V1");
    expect(v1).toContain(" Run Mode       : On          CE (cnt enable), CD (cnt disable)");
    expect(v1).toContain(" Ch(s) Enabled  : 1,0       Cmd DC  Reg C0 using (bits 3-0)");
    expect(v1).toContain(" Ch0 Threshold  : 0.700 vlts");
    expect(v1).toContain(
      " Gate Width     :   200 nS    Cmd DC  Reg C2=LowByte Reg C3=HighByte 10nS/cnt",
    );
  });

  it("V3 lists 20 buffers of the 1PPS-latched counter, 25e6 per second", async () => {
    const r = rig();
    r.advance(205_000);
    const v3 = await cmd(r, "V3");
    expect(v3[1]).toBe(" 10 Second Accumulation of 1PPS Latched 25MHz Counter. (20 line buffer)");
    const rows = v3.slice(3).filter((l) => !l.includes("Updating"));
    expect(rows).toHaveLength(19);
    for (const row of rows) expect(row).toMatch(/^ +\d+ +[0-9A-F]{1,8} +250000000$/);
    expect(v3.filter((l) => l.includes("Updating buffer"))).toHaveLength(1);
  });

  it("WC writes a control register: WC 00 13 changes the DC output", async () => {
    const r = rig();
    expect(await cmd(r, "WC 00 13")).toEqual(["WC 00 13"]);
    expect(await cmd(r, "DC")).toEqual(["DC", "DC C0=13 C1=70 C2=0A C3=00"]);
  });

  it("TL c d sets one channel, channel 4 sets all", async () => {
    const r = rig();
    await cmd(r, "TL 1 500");
    expect((await cmd(r, "TL"))[1]).toBe("TL L0=650 L1=500 L2=925 L3=20");
    await cmd(r, "TL 4 300");
    expect((await cmd(r, "TL"))[1]).toBe("TL L0=300 L1=300 L2=300 L3=300");
    expect(await cmd(r, "TL 9 1")).toEqual(["TL 9 1", " Syntax Err?"]);
    expect(await cmd(r, "TL 0 5000")).toEqual(["TL 0 5000", " Syntax Err?"]);
  });
});

describe("virtual QuarkNet board: events", () => {
  it("CE then 60 s gives about coincidencePerMin triggers (Poisson, within 4 sigma)", async () => {
    const r = rig();
    await cmd(r, "CE");
    r.advance(60_000);
    const lines = r.board.drainLines();
    const n = lines.filter(isTriggerStart).length;
    expect(Math.abs(n - 420)).toBeLessThan(4 * Math.sqrt(420));
    const events = lines.filter(isEvent);
    expect(events.length).toBeGreaterThanOrEqual(2 * n);
    expect(events.length).toBeLessThanOrEqual(5 * n);
  });

  it("a trigger never starts inside the previous one (a real board merges what falls there)", async () => {
    // A rate high enough that thousands of coincidences fall within a few ticks of each other.
    const r = rig({ coincidencePerMin: 600_000, singlesPerMin: [7e5, 7e5, 0, 0] });
    await cmd(r, "CE");
    r.advance(2_000);
    const words = r.board
      .drainLines()
      .filter(isEvent)
      .map((l) => ({ w: parseInt(l.slice(0, 8), 16), start: isTriggerStart(l) }));
    let last = -1;
    let starts = 0;
    for (const { w, start } of words) {
      if (start) {
        starts += 1;
        expect(w).toBeGreaterThan(last);
      }
      last = Math.max(last, w);
    }
    expect(starts).toBeGreaterThan(10_000);
  });

  it("event lines follow the 16-word grammar and group into 2-5 line triggers", async () => {
    const r = rig();
    await cmd(r, "CE");
    r.advance(20_000);
    const lines = (await cmd(r, "DS")).slice(0, -2);
    const events = lines.filter(isEvent);
    expect(events.length).toBeGreaterThan(50);
    let run = 0;
    for (const l of events) {
      const w = l.split(" ");
      expect(w).toHaveLength(16);
      expect(w[0]).toMatch(WORD);
      expect(w[15]).toBe("+0042");
      expect(w[12]).toBe("V");
      if (isTriggerStart(l)) {
        if (run) {
          expect(run).toBeGreaterThanOrEqual(2);
          expect(run).toBeLessThanOrEqual(5);
        }
        run = 1;
      } else run++;
      for (const b of w.slice(1, 9)) {
        const v = parseInt(b, 16);
        if (v !== 0) expect(v & 0x20).toBe(0x20);
      }
    }
  });

  it("only coincidences satisfying the current C0 fold and mask are reported", async () => {
    const r = rig();
    await cmd(r, "WC 0 14"); // channel 2 only, 2-fold: no paddle, no coincidences
    await cmd(r, "CE");
    r.advance(30_000);
    expect((await cmd(r, "DS")).filter(isEvent)).toHaveLength(0);
    await cmd(r, "WC 0 03"); // channels 0 and 1, 1-fold: any single triggers
    await cmd(r, "CE");
    r.advance(10_000);
    const out = await cmd(r, "DS");
    expect(out.filter(isTriggerStart).length).toBeGreaterThan(400);
  });

  it("GPS valid is reflected in the event lines", async () => {
    const r = rig({ gpsValid: true });
    await cmd(r, "CE");
    r.advance(5_000);
    const ev = (await cmd(r, "DS")).filter(isEvent);
    expect(ev.length).toBeGreaterThan(0);
    const w = (ev[0] ?? "").split(" ");
    expect(w[12]).toBe("A");
    expect(w[13]).toBe("05");
    expect(w[11]).toMatch(/^\d{6}$/);
  });

  it("the 1PPS word advances by cpldHz per second, and drift changes it", async () => {
    const pps = async (o: Partial<VirtualQuarkNetOptions>, secs: number): Promise<number> => {
      const r = rig({ cpldStartTicks: 0, ...o });
      await cmd(r, "CE");
      r.advance(secs * 1000);
      const ev = (await cmd(r, "DS")).filter(isEvent);
      return Math.max(...ev.map((l) => parseInt(l.split(" ")[9] ?? "", 16)));
    };
    expect(await pps({}, 10.9)).toBe(250_000_000);
    expect(await pps({ cpldDriftHzPerHour: 3600 }, 10.9)).toBe(250_000_000 + 50); // t^2/7200
  });
});

describe("virtual QuarkNet board: scalers and rate model", () => {
  const scalers = (l: string[]): number[] =>
    (l[1] ?? "")
      .split(" ")
      .slice(1)
      .map((p) => parseInt(p.slice(3), 16));

  it("default rates reproduce the LEOPARD numbers", async () => {
    const r = rig();
    await cmd(r, "RB");
    r.advance(600_000);
    const s = scalers(await cmd(r, "DS"));
    expect(Math.abs((s[0] ?? 0) / 10 - 2500)).toBeLessThan((4 * Math.sqrt(25000)) / 10);
    expect(Math.abs((s[1] ?? 0) / 10 - 630)).toBeLessThan((4 * Math.sqrt(6300)) / 10);
    expect(Math.abs((s[4] ?? 0) / 10 - 420)).toBeLessThan((4 * Math.sqrt(4200)) / 10);
    expect(s[2]).toBe(0);
    expect(s[3]).toBe(0);
  });

  it("raising TL lowers the singles", async () => {
    const count = async (thr: number): Promise<number> => {
      const r = rig();
      await cmd(r, `TL 0 ${thr}`);
      await cmd(r, "RB");
      r.advance(60_000);
      return scalers(await cmd(r, "DS"))[0] ?? 0;
    };
    const lo = await count(400);
    const hi = await count(900);
    expect(lo).toBeGreaterThan(2 * hi);
  });

  it("RB resets the scalers but not the CPLD time", async () => {
    const r = rig();
    r.advance(10_000);
    const before = scalers(await cmd(r, "DS"));
    expect(before[0]).toBeGreaterThan(0);
    await cmd(r, "RB");
    const after = scalers(await cmd(r, "DS"));
    expect(after.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(after[5]).toBe(before[5]);
  });

  it("an HV sweep makes coincidences rise and plateau, then noise singles rise", async () => {
    const run = async (v: number): Promise<{ coin: number; s1: number }> => {
      const r = rig();
      r.board.setHv(0, v);
      r.board.setHv(1, v);
      await cmd(r, "RB");
      r.advance(120_000);
      const s = scalers(await cmd(r, "DS"));
      return { coin: s[4] ?? 0, s1: s[1] ?? 0 };
    };
    const volts = [0.5, 0.65, 0.75, 0.85, 0.95, 1.05, 1.3, 1.5];
    const res: Record<string, { coin: number; s1: number }> = {};
    for (const v of volts) res[String(v)] = await run(v);
    const c = (v: number): number => res[String(v)]?.coin ?? 0;
    const s = (v: number): number => res[String(v)]?.s1 ?? 0;
    expect(c(0.5)).toBeLessThan(c(0.65));
    expect(c(0.65)).toBeLessThan(c(0.75));
    expect(c(0.75)).toBeLessThan(c(0.85));
    expect(Math.abs(c(1.05) - c(0.95)) / c(0.95)).toBeLessThan(0.15); // plateau
    expect(c(0.95)).toBeGreaterThan(0.9 * c(0.85));
    expect(s(1.5)).toBeGreaterThan(5 * s(0.95));
    expect(s(1.3)).toBeGreaterThan(s(1.05));
  });

  it("setHv rejects a channel outside 0..3", () => {
    expect(() => rig().board.setHv(4, 1)).toThrow(RangeError);
  });

  it("quarkNetRates is pure and respects fold and thresholds", () => {
    const base = quarkNetRates({
      hv: [0.85, 0.85, 0, 0],
      thresholdsMv: [650, 925, 925, 20],
      c0: 0x17,
      gateNs: 100,
    });
    expect(base.singlesPerMin[0]).toBeCloseTo(2500, 0);
    expect(base.singlesPerMin[1]).toBeCloseTo(630, 0);
    expect(base.triggersPerMin).toBeCloseTo(420, 0);
    const high = quarkNetRates({
      hv: [0.85, 0.85, 0, 0],
      thresholdsMv: [1200, 925, 925, 20],
      c0: 0x17,
      gateNs: 100,
    });
    expect(high.triggersPerMin).toBeLessThan(base.triggersPerMin);
  });

  it("ST a b emits the status line and an unlabelled DS every b minutes; a=3 resets scalers", async () => {
    const r = rig({ gpsValid: true });
    expect(await cmd(r, "ST 3 1")).toEqual(["ST 3 1"]);
    r.advance(59_000);
    expect((await cmd(r, "TH")).some((l) => l.startsWith("ST "))).toBe(false);
    r.advance(2_000);
    const out = await cmd(r, "TI");
    const iST = out.findIndex((l) => l.startsWith("ST "));
    expect(iST).toBeGreaterThanOrEqual(0);
    expect(out[iST]).toMatch(
      /^ST \d{4} [+-]\d{3} [+-]\d{3} \d{4} \d{6} \d{6} [AV] {1,2}\d{2} [0-9A-F]{8} \d{3} \d{4} [0-9A-F]{8} 000A7017$/,
    );
    expect(out[iST + 1]).toMatch(/^DS( [0-9A-F]{8}){5}$/);
    expect(out[iST + 1]).not.toBe("DS 00000000 00000000 00000000 00000000 00000000");
    const s = (await cmd(r, "DS"))[1] ?? "";
    expect(parseInt(s.slice(7, 15), 16)).toBeLessThan(500); // reset at 60 s, ~1 s of counts
  });
});

describe("virtual QuarkNet board: power cycle, determinism, rollover", () => {
  it("powerCycle emits 00000000 initialising lines first and restores defaults", async () => {
    const r = rig();
    await cmd(r, "WC 0 13");
    await cmd(r, "TL 4 100");
    await cmd(r, "CE");
    r.advance(10_000);
    r.board.drainLines();
    r.board.powerCycle();
    const out = r.board.drainLines();
    expect(out.length).toBeGreaterThanOrEqual(2);
    for (const l of out) {
      expect(l).toMatch(EVENT);
      expect(l.startsWith("00000000 ")).toBe(true);
    }
    expect(await cmd(r, "DC")).toEqual(["DC C0=17 C1=70 C2=0A C3=00"].flatMap((x) => ["DC", x]));
    expect((await cmd(r, "TL"))[1]).toBe("TL L0=650 L1=925 L2=925 L3=20");
    const ds = (await cmd(r, "DS"))[1] ?? "";
    expect(ds).toMatch(/^DS S0=0000[0-9A-F]{4} /);
    expect(r.board.drainLines()).toEqual([]);
  });

  it("the same seed gives identical output, a different seed does not", async () => {
    const run = async (seed: number): Promise<string[]> => {
      const r = rig({ seed });
      await cmd(r, "CE");
      r.advance(15_000);
      return cmd(r, "DS");
    };
    const a = await run(11);
    expect(a.length).toBeGreaterThan(50);
    expect(await run(11)).toEqual(a);
    expect(await run(12)).not.toEqual(a);
  });

  it("the 32-bit CPLD counter rolls over", async () => {
    const r = rig({ cpldStartTicks: 0xffffff00 });
    r.advance(1_000);
    const ds = (await cmd(r, "DS"))[1] ?? "";
    expect(
      ds.endsWith(
        `S5=${((0xffffff00 + 25_000_000) >>> 0).toString(16).toUpperCase().padStart(8, "0")}`,
      ),
    ).toBe(true);
    expect((0xffffff00 + 25_000_000) % 2 ** 32).toBeLessThan(0xffffff00);
  });

  it("works as a LineSource: lines arrive as CRLF-terminated bytes after the comment", async () => {
    let now = 5_000;
    const board = createVirtualQuarkNet({
      seed: 3,
      nowMs: () => now,
      sleep: () => {
        now += 100;
        return Promise.resolve();
      },
    });
    await board.write("TL\r");
    const seen: string[] = [];
    for await (const l of board) {
      seen.push(new TextDecoder().decode(l.bytes));
      if (seen.length === 3) break;
    }
    expect(seen).toEqual([
      `${SYNTHETIC_COMMENT}\r\n`,
      "TL\r\n",
      "TL L0=650 L1=925 L2=925 L3=20\r\n",
    ]);
    await board.close();
  });
});
