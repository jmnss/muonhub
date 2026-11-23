/**
 * QuarkNet CRMD 6000 command formatting and classification (spec 0093 FR1). Pure: no I/O.
 * Verified against the LEOPARD board, firmware "Qnet2.5 Vers 1.12" (capture of 2026-11-23).
 */

/** Commands end with CR only. A trailing LF makes the board answer "Syntax Err?" to the next one. */
export const COMMAND_EOL = "\r";

function assertInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}, got ${String(value)}`);
  }
}

function hex2(value: number): string {
  return value.toString(16).toUpperCase().padStart(2, "0");
}

/**
 * `WC 00 xy`: low nibble is the channel mask (bit n = channel n), bits 4-5 hold `fold - 1`.
 * `fold` cannot exceed the number of active channels.
 */
export function formatWcCommand(activeChannels: readonly number[], fold: number): string {
  let mask = 0;
  for (const ch of activeChannels) {
    assertInt("channel", ch, 0, 3);
    const bit = 1 << ch;
    if (mask & bit) throw new RangeError(`duplicate channel ${String(ch)}`);
    mask |= bit;
  }
  if (activeChannels.length === 0) throw new RangeError("at least one active channel is required");
  assertInt("fold", fold, 1, 4);
  if (fold > activeChannels.length) {
    throw new RangeError(
      `fold ${String(fold)} exceeds ${String(activeChannels.length)} active channels`,
    );
  }
  return `WC 00 ${hex2(mask | ((fold - 1) << 4))}`;
}

/**
 * Gate width registers: `WC 02` is the low byte and `WC 03` the high byte. `gateTicks` counts the
 * 10 ns register units (firmware help: "WC 2 nn(10nS/cnt)"), not CPLD event-clock ticks (a separate
 * 25 MHz counter). Integer 1..0xFFFF.
 */
export function formatGateCommands(gateTicks: number): [string, string] {
  assertInt("gateTicks", gateTicks, 1, 0xffff);
  return [`WC 02 ${hex2(gateTicks & 0xff)}`, `WC 03 ${hex2(gateTicks >> 8)}`];
}

/** Gate width in nanoseconds for a register count (10 ns per count). */
export function gateWidthNs(gateTicks: number): number {
  return gateTicks * 10;
}

/**
 * `TL c d`: threshold level, channel 0..3 (4 = all), data 0..4095 mV. Positive mV in this firmware.
 */
export function formatTlCommand(channel: 0 | 1 | 2 | 3 | 4, thresholdMv: number): string {
  assertInt("channel", channel, 0, 4);
  assertInt("thresholdMv", thresholdMv, 0, 4095);
  return `TL ${String(channel)} ${String(thresholdMv)}`;
}

export type CommandKind = "query" | "config";

// prettier-ignore
const QUERY_COMMANDS: ReadonlySet<string> = new Set([
  "DG", "DS", "DC", "DT", "BA", "TH", "TI", "H1", "HE", "HB", "HS", "HT", "V1", "V2", "V3", "TL",
]);

/** `query` only for the known read-only commands with no arguments; everything else is `config`. */
export function classifyCommand(line: string): CommandKind {
  return QUERY_COMMANDS.has(line.trim().toUpperCase()) ? "query" : "config";
}

export function validateConsoleLine(
  line: string,
): { ok: true; line: string } | { ok: false; reason: string } {
  const trimmed = line.trim();
  if (trimmed.length < 1 || trimmed.length > 64) {
    return { ok: false, reason: "line must be 1 to 64 characters" };
  }
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    return { ok: false, reason: "only printable ASCII is allowed" };
  }
  return { ok: true, line: trimmed };
}

/** Strict hex counter word: 1..8 hex digits, returned as an unsigned integer. */
export function parseHexCount(word: string): number {
  if (!/^[0-9A-Fa-f]{1,8}$/.test(word)) {
    throw new RangeError(`not a 1..8 digit hex word: ${JSON.stringify(word)}`);
  }
  return parseInt(word, 16);
}
