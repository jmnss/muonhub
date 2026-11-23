/**
 * Text rendering of the QuarkNet CRMD 6000 serial grammar (spec 0093 FR5).
 *
 * Every format here was observed on the LEOPARD board and is documented in
 * `docs/science/SERIAL-FORMATS.md` section 6. This module is pure (strings in, strings out) and
 * deliberately independent of `apps/agent`.
 */

export const SYNTAX_ERR = " Syntax Err?";

export function hex(value: number, digits: number): string {
  const mod = 2 ** (4 * digits);
  const v = ((Math.trunc(value) % mod) + mod) % mod;
  return v.toString(16).toUpperCase().padStart(digits, "0");
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Signed decimal with sign and at least `digits` digits: `+0042`. */
export function signed(value: number, digits: number): string {
  return `${value < 0 ? "-" : "+"}${String(Math.abs(Math.trunc(value))).padStart(digits, "0")}`;
}

export interface GpsStamp {
  /** `HHMMSS` */
  readonly utc: string;
  /** `ddmmyy` */
  readonly date: string;
  readonly hh: string;
  readonly mm: string;
  readonly ss: string;
  readonly dd: string;
  readonly mo: string;
  readonly yy: string;
}

/** Stamp for a UTC instant (whole seconds). */
export function stampFromUtc(ms: number): GpsStamp {
  const d = new Date(Math.floor(ms / 1000) * 1000);
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  const dd = pad2(d.getUTCDate());
  const mo = pad2(d.getUTCMonth() + 1);
  const yy = pad2(d.getUTCFullYear() % 100);
  return { utc: `${hh}${mm}${ss}`, date: `${dd}${mo}${yy}`, hh, mm, ss, dd, mo, yy };
}

/** Stamp used while the GPS has no lock: seconds since power-up and the GPS epoch date. */
export function stampFromUptime(uptimeS: number): GpsStamp {
  const s = Math.floor(uptimeS) % 86_400;
  const hh = pad2(Math.floor(s / 3600));
  const mm = pad2(Math.floor((s % 3600) / 60));
  const ss = pad2(s % 60);
  return { utc: `${hh}${mm}${ss}`, date: "060180", hh, mm, ss, dd: "06", mo: "01", yy: "80" };
}

export interface EventLineFields {
  /** CPLD timer (32 bit) at this line. */
  readonly timer: number;
  /** 8 edge bytes RE0 FE0 RE1 FE1 RE2 FE2 RE3 FE3. */
  readonly edges: readonly number[];
  /** 1PPS-latched CPLD count. */
  readonly pps: number;
  readonly stamp: GpsStamp;
  readonly valid: boolean;
  readonly sats: number;
  /** Trigger IRQ status nibble. */
  readonly status: number;
  readonly delayMs: number;
}

/** The 16-word event line: `3114D4E2 B2 00 ... 30EAFC57 001435.008 060180 V 00 0 +0042`. */
export function formatEventLine(f: EventLineFields): string {
  return [
    hex(f.timer, 8),
    ...f.edges.map((b) => hex(b, 2)),
    hex(f.pps, 8),
    `${f.stamp.utc}.000`,
    f.stamp.date,
    f.valid ? "A" : "V",
    pad2(f.sats),
    hex(f.status, 1),
    signed(f.delayMs, 4),
  ].join(" ");
}

export function formatScalers(s: readonly number[], cpldTime: number): string {
  return `DS S0=${hex(s[0] ?? 0, 8)} S1=${hex(s[1] ?? 0, 8)} S2=${hex(s[2] ?? 0, 8)} S3=${hex(
    s[3] ?? 0,
    8,
  )} S4=${hex(s[4] ?? 0, 8)} S5=${hex(cpldTime, 8)}`;
}

/** The unlabelled `DS` line that follows `ST`: five counters, no labels. */
export function formatPeriodicScalers(s: readonly number[]): string {
  return `DS ${[0, 1, 2, 3, 4].map((i) => hex(s[i] ?? 0, 8)).join(" ")}`;
}

export interface StatusFields {
  readonly pressureMbar: number;
  readonly gpsDegC: number;
  readonly delayMs: number;
  readonly vccMv: number;
  readonly stamp: GpsStamp;
  readonly valid: boolean;
  readonly sats: number;
  readonly ppsTime: number;
  readonly codeVersion: string;
  readonly serial: string;
  readonly tmcRegs: string;
  readonly cntlRegs: string;
}

/** `ST 0985 +240 +034 3325 001443 060180 V 00 3E543697 112 7010 00DBD700 000A7117`. */
export function formatStatus(f: StatusFields): string {
  return [
    "ST",
    String(Math.round(f.pressureMbar)).padStart(4, "0"),
    signed(Math.round(f.gpsDegC * 10), 3),
    signed(f.delayMs, 3),
    String(f.vccMv).padStart(4, "0"),
    f.stamp.utc,
    f.stamp.date,
    // The observed no-lock line is `V 00`; the valid example of HS has two spaces: `A  05`.
    f.valid ? `A  ${pad2(f.sats)}` : `V ${pad2(f.sats)}`,
    hex(f.ppsTime, 8),
    f.codeVersion,
    f.serial,
    f.tmcRegs,
    f.cntlRegs,
  ].join(" ");
}

export interface GpsFields {
  readonly stamp: GpsStamp;
  readonly valid: boolean;
  readonly sats: number;
  readonly fpgaTime: number;
  readonly fpgaFreqHz: number;
}

/** The 11 lines after the `DG` echo. Coordinates are zeroed, as in the committed fixture. */
export function formatDg(f: GpsFields): string[] {
  return [
    ` Date+Time: ${f.stamp.dd}/${f.stamp.mo}/${f.stamp.yy} ${f.stamp.hh}:${f.stamp.mm}:${f.stamp.ss}.000`,
    ` Status:    ${f.valid ? "A (valid)" : "V (invalid)"}`,
    ` PosFix#:   ${f.valid ? 1 : 0}`,
    " Latitude:   00:00.000000 S",
    " Longitude: 000:00.000000 W",
    " Altitude:  2446.411m",
    ` Sats used: ${f.sats}`,
    " PPS delay: +0000 msec         (CE=1 updates PPS,FPGA data)",
    ` FPGA time: ${hex(f.fpgaTime, 8)}`,
    ` FPGA freq: ${Math.round(f.fpgaFreqHz)} Hz        (Cmd V3, freq history)`,
    " ChkSumErr: 0",
  ];
}

export interface ConfigView {
  readonly running: boolean;
  /** C0..C3 */
  readonly c: readonly number[];
  /** T0..T3 */
  readonly t: readonly number[];
  readonly thresholdsMv: readonly number[];
}

const cell = (s: string, width: number): string => s.padEnd(width);

/** Gate width in ns: C2 low byte + C3 high byte, 10 ns per count. */
export function gateNs(c: readonly number[]): number {
  return ((c[2] ?? 0) + 256 * (c[3] ?? 0)) * 10;
}

/** Pipeline delay in ns: T2 (write delay), 10 ns per count. */
export function pipelineNs(t: readonly number[]): number {
  return (t[2] ?? 0) * 10;
}

/** The `V1` block, derived from the board state. */
export function formatV1(v: ConfigView): string[] {
  const c0 = v.c[0] ?? 0;
  const enabled = [3, 2, 1, 0].filter((b) => (c0 >> b) & 1).join(",");
  const gate = gateNs(v.c);
  const delay = pipelineNs(v.t);
  const capture = Math.max(0, gate - delay);
  const p4 = (n: number): string => ` ${String(n).padStart(4)}`;
  const p5 = (n: number): string => String(n).padStart(5);
  const lines = [
    ` Run Mode       : ${cell(v.running ? "On" : "Off", 12)}CE (cnt enable), CD (cnt disable)`,
    ` Ch(s) Enabled  : ${cell(enabled, 10)}Cmd DC  Reg C0 using (bits 3-0)`,
    " Veto Enable    : Off         VE 0 (Off),  VE 1 (On)",
    ` Veto Select    : ${cell(`Ch${(c0 >> 6) & 3}`, 12)}Cmd DC  Reg C0 using (bits 7,6)`,
    ` Coincidence 1-4: ${cell(`${((c0 >> 4) & 3) + 1}-Fold`, 12)}Cmd DC  Reg C0 using (bits 5,4)`,
    ` Pipe Line Delay: ${p5(delay)} nS    Cmd DT  Reg T1=rDelay  Reg T2=wDelay  10nS/cnt`,
    ` Gate Width     : ${p5(gate)} nS    Cmd DC  Reg C2=LowByte Reg C3=HighByte 10nS/cnt`,
    " Veto Width     :     0 nS    Cmd VG  (10nS/cnt)",
    ...v.thresholdsMv.map((mv, i) => ` Ch${i} Threshold  : ${(mv / 1000).toFixed(3)} vlts`),
    " Test Pulser Vlt: 3.000 vlts",
    " Test Pulse Ena : On",
    " Example line for 1 of 4 channels. (Line Drawing, Not to Scale)",
    " Input Pulse edges (begin/end) set rising/falling tags bits.",
    " ____~~~~~~_________________________________ Input Pulse, Gate cycle begins",
    " __________________~________________________ Delayed Rise Edge 'RE' Tag Bit",
    " ________________________~__________________ Delayed Fall Edge 'FE' Tag Bit",
    "     _____________                           Tag Bits delayed by PipeLnDly",
    ` ___|             |_________________________ PipeLineDelay :${p4(delay)}nS`,
    "                   _____________________",
    ` _________________|                     |___ Capture Window:${p4(capture)}nS`,
    "     ___________________________________",
    ` ___|                                   |___ Gate Width    :${p4(gate).padStart(5)}nS`,
    " If 'RE','FE' are outside Capture Window, data tag bit(s) will be missing.",
    " CaptureWindow = GateWidth - PipeLineDelay",
    " The default Pipe Line Delay is 40nS, default Gate Width is 100nS.",
    " Setup CMD sequence for Pipeline Delay.  CD,  WT 1 0, WT 2 nn (10nS/cnt)",
    " Setup CMD sequence for Gate Width.  CD, WC 2 nn(10nS/cnt), WC 3 nn (2.56uS/cnt)",
  ];
  return lines;
}

/** `V2`: barometer, temperature and supply readings (constant on the virtual board). */
export const V2_LINES: readonly string[] = [
  "Barometer Pressure Sensor",
  "  Calibration Voltage  = 1200 mVolts   Use Cmd 'BA' to calibrate.",
  "  Sensor Output Voltage= 1084 mVolts   (2.93mV *  370 Cnts)",
  "  Pressure mBar        = 985.5        (1084.1 - 1500)/15 + 1013.25",
  "  Pressure inch        = 29.49         (mBar / 33.42)",
  "Timer Capture/Compare Channel",
  "  TempC  = 24.0    421- (751*(63016/119212)) (PulseHighTime/PulseLowTime)",
  "  TempF  = 75.2    (TempC * 1.8) + 32",
  "Analog to Digital Converter Channels(ADC)",
  "  Vcc 1.80V = 1.83 vlts     (2.93mV *  623 Cnts)",
  "  Vcc 1.20V = 1.20 vlts     (2.93mV *  410 Cnts)",
  "  Pos 2.50V = 2.46 vlts     (2.93mV *  840 Cnts)",
  "  Neg 5.00V = 5.08 vlts     (7.38mV *  689 Cnts)",
  "  Vcc 3.30V = 3.33 vlts     (4.84mV *  687 Cnts)",
  "  Pos 5.00V = 4.92 vlts     (7.38mV *  667 Cnts)",
  "  5V Test    Max=4.93v    Min=4.92v    Noise=0.015v",
];

export const BA_LINES: readonly string[] = [
  "BA 1200",
  " Adjust this count 1200 to calibrate sensor in mBar.",
  " mBar now reads  = 985.5  (use cmd 'SA' when done)",
];

/**
 * The `V3` block: a 20-line ring buffer of the 1PPS-latched counter, one entry per 10 s.
 * `entries[i]` is `{ now, diff }` of buffer i+1, or null for the slot being updated.
 */
export function formatV3(entries: readonly ({ now: number; diff: number } | null)[]): string[] {
  const lines = [
    " 10 Second Accumulation of 1PPS Latched 25MHz Counter. (20 line buffer)",
    "  Buffer     Now (hex)     Prev-Now (dec) (25e6*10)",
  ];
  entries.forEach((e, i) => {
    const n = String(i + 1).padStart(6);
    lines.push(
      e
        ? `${n}${hex(e.now, 8)
            .replace(/^0+(?=.)/, "")
            .padStart(15)}${String(e.diff).padStart(16)}`
        : `${n}         ------          ------    Updating buffer ${String(i + 1).padStart(2)}`,
    );
  });
  return lines;
}

/** `TI 00 00:08:06.509` (days, then hh:mm:ss.mmm since power-up). */
export function formatTi(uptimeMs: number): string {
  const total = Math.floor(uptimeMs);
  const ms = total % 1000;
  const s = Math.floor(total / 1000);
  const days = Math.floor(s / 86_400);
  const rem = s % 86_400;
  return `TI ${pad2(days)} ${pad2(Math.floor(rem / 3600))}:${pad2(Math.floor((rem % 3600) / 60))}:${pad2(
    rem % 60,
  )}.${String(ms).padStart(3, "0")}`;
}
