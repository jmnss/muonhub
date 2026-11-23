import { describe, expect, it } from "vitest";
import {
  COMMAND_EOL,
  classifyCommand,
  formatGateCommands,
  formatTlCommand,
  formatWcCommand,
  gateWidthNs,
  parseHexCount,
  validateConsoleLine,
} from "./commands.js";

describe("formatWcCommand", () => {
  it("encodes the channel mask and the fold", () => {
    expect(formatWcCommand([0, 1], 2)).toBe("WC 00 13");
    expect(formatWcCommand([0, 1, 2, 3], 2)).toBe("WC 00 1F");
    expect(formatWcCommand([0, 2, 3], 3)).toBe("WC 00 2D");
    expect(formatWcCommand([0, 1, 3], 3)).toBe("WC 00 2B");
  });
  it("rejects impossible requests", () => {
    expect(() => formatWcCommand([0, 1], 3)).toThrow(RangeError);
    expect(() => formatWcCommand([4], 1)).toThrow(RangeError);
    expect(() => formatWcCommand([], 1)).toThrow(RangeError);
    expect(() => formatWcCommand([0, 0], 2)).toThrow(RangeError);
    expect(() => formatWcCommand([0, 1], 0)).toThrow(RangeError);
  });
});

describe("gate commands", () => {
  it("splits the gate into low and high register bytes", () => {
    expect(formatGateCommands(100)).toEqual(["WC 02 64", "WC 03 00"]);
    expect(formatGateCommands(0x1abc)).toEqual(["WC 02 BC", "WC 03 1A"]);
    expect(formatGateCommands(0xffff)).toEqual(["WC 02 FF", "WC 03 FF"]);
  });
  it("rejects out-of-range ticks", () => {
    expect(() => formatGateCommands(0)).toThrow(RangeError);
    expect(() => formatGateCommands(0x10000)).toThrow(RangeError);
    expect(() => formatGateCommands(1.5)).toThrow(RangeError);
  });
  it("converts register counts to nanoseconds (10 ns per count)", () => {
    expect(gateWidthNs(100)).toBe(1000);
  });
});

describe("formatTlCommand", () => {
  it("formats positive mV thresholds", () => {
    expect(formatTlCommand(2, 500)).toBe("TL 2 500");
    expect(formatTlCommand(4, 0)).toBe("TL 4 0");
    expect(formatTlCommand(0, 4095)).toBe("TL 0 4095");
  });
  it("rejects out-of-range values", () => {
    expect(() => formatTlCommand(5 as 4, 100)).toThrow(RangeError);
    expect(() => formatTlCommand(0, 4096)).toThrow(RangeError);
    expect(() => formatTlCommand(0, -1)).toThrow(RangeError);
    expect(() => formatTlCommand(0, 1.5)).toThrow(RangeError);
  });
});

describe("classifyCommand", () => {
  it.each([
    "DG",
    "DS",
    "DC",
    "DT",
    "BA",
    "TH",
    "TI",
    "H1",
    "HE",
    "HB",
    "HS",
    "HT",
    "V1",
    "V2",
    "V3",
    "TL",
  ])("%s is a query", (c) => {
    expect(classifyCommand(c)).toBe("query");
    expect(classifyCommand(`  ${c.toLowerCase()} `)).toBe("query");
  });
  it("everything else is config", () => {
    expect(classifyCommand("TL 0 300")).toBe("config");
    expect(classifyCommand("DS 1")).toBe("config");
    expect(classifyCommand("ST 3 5")).toBe("config");
    expect(classifyCommand("H2")).toBe("config");
    expect(classifyCommand("XYZ")).toBe("config");
    expect(classifyCommand("")).toBe("config");
  });
});

describe("validateConsoleLine", () => {
  it("accepts and trims plain lines", () => {
    expect(validateConsoleLine("  DG ")).toEqual({ ok: true, line: "DG" });
  });
  it("rejects control characters, empty and long lines", () => {
    expect(validateConsoleLine("TL 0 300\r\nRE").ok).toBe(false);
    expect(validateConsoleLine("   ").ok).toBe(false);
    expect(validateConsoleLine("A".repeat(65)).ok).toBe(false);
    expect(validateConsoleLine("A".repeat(64)).ok).toBe(true);
    expect(validateConsoleLine("café").ok).toBe(false);
  });
});

describe("COMMAND_EOL", () => {
  it("is CR only", () => {
    expect(COMMAND_EOL).toBe("\r");
  });
});

describe("parseHexCount", () => {
  it("parses 1..8 hex digits", () => {
    expect(parseHexCount("000009BC")).toBe(2492);
    expect(parseHexCount("1A0")).toBe(416);
    expect(parseHexCount("ffffffff")).toBe(4294967295);
  });
  it("rejects anything else", () => {
    for (const bad of ["", "12G", "123456789", " 12", "0x12", "-1"]) {
      expect(() => parseHexCount(bad)).toThrow(RangeError);
    }
  });
});
