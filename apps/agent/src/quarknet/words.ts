/**
 * QuarkNet CRMD 6000 event record: the 16 whitespace-separated words (spec 0093 FR2).
 * Verified against the LEOPARD board, firmware "Qnet2.5 Vers 1.12" (capture of 2026-11-23).
 */
import { parseHexCount } from "./commands.js";

export interface EventWords {
  /** Word 1: CPLD count at the trigger (32-bit). */
  trigger: number;
  /** Words 2-9: RE0 FE0 RE1 FE1 RE2 FE2 RE3 FE3, one byte each. */
  edges: readonly number[];
  /** Word 10: CPLD count at the latest 1PPS. */
  pps: number;
  /** Word 11: GPS UTC `HHMMSS.mmm`, kept verbatim. */
  gpsTime: string;
  /** Word 12: GPS date `ddmmyy`, kept verbatim. */
  gpsDate: string;
  /** Word 13: `A` (valid) or `V`. */
  gpsValid: boolean;
  /** Word 14: satellites in view. */
  satellites: number;
  /** Word 15: DAQ status flags (hex, may be one digit), raw. */
  status: number;
  /** Status bit 0x2 on this firmware: trigger FIFO full. (Bits 0x1 and 0x4 are unused.) */
  fifoFull: boolean;
  /** Status bit 0x8 on this firmware: current or last 1PPS tick not within 25 MHz +-50 ns. */
  ppsOutOfTolerance: boolean;
  /** Word 16: 1PPS to GPS delay in ms (signed decimal, explicit sign). */
  ppsDelayMs: number;
}

/** Bumped whenever decoding or assembly semantics change. */
export const DECODER_VERSION = 1;

export const EDGE_NEW_TRIGGER = 0x80;
export const EDGE_VALID = 0x20;
export const EDGE_TMC_MASK = 0x1f;
/** Number of TMC (fine time) bins per CPLD tick. */
export const TMC_BINS = 32;

/** Returns the decoded record, or `null` when the line is not exactly a well-formed 16-word event. */
export function decodeEventLine(text: string): EventWords | null {
  const words = text.trim().split(/\s+/);
  if (words.length !== 16) return null;
  // prettier-ignore
  const [w1, , , , , , , , , w10, w11, w12, w13, w14, w15, w16] = words as [
    string, string, string, string, string, string, string, string, string, string, string,
    string, string, string, string, string,
  ];
  if (!/^[0-9A-Fa-f]{8}$/.test(w1) || !/^[0-9A-Fa-f]{8}$/.test(w10)) return null;
  const edges: number[] = [];
  for (let i = 1; i <= 8; i++) {
    const w = words[i] as string;
    if (!/^[0-9A-Fa-f]{2}$/.test(w)) return null;
    edges.push(parseInt(w, 16));
  }
  if (!/^\d{6}\.\d{3}$/.test(w11)) return null;
  if (!/^\d{6}$/.test(w12)) return null;
  if (w13 !== "A" && w13 !== "V") return null;
  if (!/^\d{1,2}$/.test(w14)) return null;
  if (!/^[0-9A-Fa-f]{1,8}$/.test(w15)) return null;
  if (!/^[+-]\d+$/.test(w16)) return null;
  const status = parseHexCount(w15);
  return {
    trigger: parseHexCount(w1),
    edges,
    pps: parseHexCount(w10),
    gpsTime: w11,
    gpsDate: w12,
    gpsValid: w13 === "A",
    satellites: parseInt(w14, 10),
    status,
    fifoFull: (status & 0x2) !== 0,
    ppsOutOfTolerance: (status & 0x8) !== 0,
    ppsDelayMs: parseInt(w16, 10),
  };
}
