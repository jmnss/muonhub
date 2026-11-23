/**
 * `muonhub-agent capture` (spec 0087 FR17): baud scan, hex dump, per-column statistics, proposed
 * device type, and a fixture file for tests. It refuses to run while the daemon holds the same port
 * (it can read the daemon's raw socket instead with `--from-socket`).
 */
import { createConnection } from "node:net";
import { writeFileSync } from "node:fs";
import { SerialPort } from "serialport";
import { LineFramer } from "../framing/framer.js";
import { serializeTranscript, type TranscriptEntry } from "./transcript.js";
import { analyzeCapture, baudScore, BAUD_CANDIDATES, formatAnalysis, hexDump } from "./analyze.js";

export interface CaptureOptions {
  port?: string;
  baud: "auto" | number;
  minutes: number;
  fromSocket?: string;
  out?: string;
  /** Line terminator for sent commands (default CR; the QuarkNet 6000 treats a trailing LF as the start of the next command). */
  eol?: "cr" | "crlf";
  /** Commands to send (transcript mode); each is written with `eol`, `gapMs` apart. */
  send?: readonly string[];
  /** Milliseconds between commands (default 1500). */
  gapMs?: number;
  /** Record a JSONL transcript of both directions to `out`. */
  transcript?: boolean;
  /** Capture duration in seconds; overrides `minutes` when given. */
  seconds?: number;
  print: (line: string) => void;
}

function readSerial(path: string, baud: number, ms: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const port = new SerialPort({ path, baudRate: baud, autoOpen: false });
    const chunks: Buffer[] = [];
    port.on("data", (d: Buffer) => chunks.push(d));
    port.open((error) => {
      if (error) {
        reject(error);
        return;
      }
      setTimeout(() => {
        port.close(() => resolve(new Uint8Array(Buffer.concat(chunks))));
      }, ms);
    });
  });
}

function readSocket(path: string, ms: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = createConnection(path);
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    setTimeout(() => {
      sock.destroy();
      resolve(new Uint8Array(Buffer.concat(chunks)));
    }, ms);
  });
}

const FIRST_COMMAND_DELAY_MS = 500;
const LIVE_PRINT_LIMIT = 200;

/** A command is printable ASCII (0x20-0x7E), 1..64 characters. */
export function isValidCommand(cmd: string): boolean {
  return /^[\x20-\x7e]{1,64}$/.test(cmd);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function runTranscript(o: CaptureOptions): Promise<number> {
  const send = o.send ?? [];
  const bad = send.find((c) => !isValidCommand(c));
  if (bad !== undefined) {
    o.print(`invalid --send value ${JSON.stringify(bad)}: use 1..64 printable ASCII characters`);
    return 2;
  }
  if (o.fromSocket !== undefined) {
    o.print("--send/--transcript cannot be combined with --from-socket (the socket is read-only)");
    return 2;
  }
  if (o.port === undefined) {
    o.print("--port <path under /dev/serial/by-id> is required");
    return 2;
  }
  if (o.baud === "auto") {
    o.print(
      "--send/--transcript need an explicit --baud (no auto scan), for example --baud 115200",
    );
    return 2;
  }
  if (!Number.isFinite(o.baud) || o.baud <= 0) {
    o.print("--baud must be a positive number");
    return 2;
  }
  if (o.out === undefined) {
    o.print("--out <file.jsonl> is required with --send/--transcript");
    return 2;
  }
  const gapMs = o.gapMs ?? 1500;
  if (!Number.isFinite(gapMs) || gapMs < 0) {
    o.print("--gap-ms must be a non-negative number");
    return 2;
  }
  const durationMs =
    o.seconds === undefined ? Math.max(1, o.minutes) * 60_000 : Math.max(1, o.seconds) * 1000;
  if (!Number.isFinite(durationMs)) {
    o.print("--seconds/--minutes must be numbers");
    return 2;
  }

  const entries: TranscriptEntry[] = [];
  let printed = 0;
  const record = (dir: "in" | "out", text: string): void => {
    entries.push({ t: Date.now(), dir, text });
    if (printed < LIVE_PRINT_LIMIT) {
      printed++;
      o.print(`${dir === "in" ? "<" : ">"} ${text}`);
    }
  };

  const port = new SerialPort({ path: o.port, baudRate: o.baud, autoOpen: false });
  const framer = new LineFramer();
  let portError: Error | null = null;
  port.on("error", (e: Error) => {
    portError ??= e;
  });
  port.on("data", (d: Buffer) => {
    for (const line of framer.push(d, Date.now(), "0")) record("in", line.text);
  });
  const closePort = (): Promise<void> =>
    new Promise((resolve) => {
      if (!port.isOpen) resolve();
      else port.close(() => resolve());
    });

  try {
    await new Promise<void>((resolve, reject) => {
      port.open((error) => (error ? reject(error) : resolve()));
    });
    o.print(
      `recording ${String(durationMs / 1000)} s from ${o.port} at ${String(o.baud)} baud, ${String(send.length)} command(s) ...`,
    );
    const start = Date.now();
    await sleep(FIRST_COMMAND_DELAY_MS);
    for (let i = 0; i < send.length; i++) {
      if (portError !== null) throw portError;
      const cmd = send[i] as string;
      await new Promise<void>((resolve, reject) => {
        port.write(cmd + (o.eol === "crlf" ? "\r\n" : "\r"), (e) => (e ? reject(e) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        port.drain((e) => (e ? reject(e) : resolve()));
      });
      record("out", cmd);
      if (i < send.length - 1) await sleep(gapMs);
    }
    const remaining = durationMs - (Date.now() - start);
    if (remaining > 0) await sleep(remaining);
    if (portError !== null) throw portError;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    o.print(`cannot use the port: ${msg}`);
    if (/lock|busy|resource|temporarily|EAGAIN/i.test(msg)) {
      o.print("the daemon probably holds this port; stop it before running a command capture.");
    }
    await closePort();
    if (entries.length > 0) {
      writeFileSync(o.out, serializeTranscript(entries));
      o.print(`partial transcript written: ${o.out} (${String(entries.length)} entries)`);
    }
    return 1;
  }
  await closePort();
  writeFileSync(o.out, serializeTranscript(entries));
  const nIn = entries.filter((e) => e.dir === "in").length;
  const nOut = entries.length - nIn;
  o.print(
    `\ntranscript written: ${o.out} (${String(nIn)} in, ${String(nOut)} out)` +
      (nIn + nOut > LIVE_PRINT_LIMIT
        ? `; only the first ${String(LIVE_PRINT_LIMIT)} lines were shown`
        : ""),
  );
  return 0;
}

export async function runCapture(o: CaptureOptions): Promise<number> {
  if ((o.send !== undefined && o.send.length > 0) || o.transcript === true) {
    return runTranscript(o);
  }
  const ms = Math.max(1, o.minutes) * 60_000;
  let bytes: Uint8Array;
  let baud: number | null = null;
  try {
    if (o.fromSocket !== undefined) {
      o.print(`reading the daemon's raw socket ${o.fromSocket} for ${String(o.minutes)} min ...`);
      bytes = await readSocket(o.fromSocket, ms);
    } else {
      if (o.port === undefined) {
        o.print("--port <path under /dev/serial/by-id> is required (or --from-socket)");
        return 2;
      }
      if (o.baud === "auto") {
        let best = { baud: 0, score: -1 };
        for (const b of BAUD_CANDIDATES) {
          o.print(`scanning ${String(b)} baud ...`);
          const sample = await readSerial(o.port, b, 3000);
          const score = baudScore(sample);
          o.print(`  ${String(b)}: score ${score.toFixed(2)} (${String(sample.length)} bytes)`);
          if (score > best.score) best = { baud: b, score };
        }
        if (best.score < 0.5) {
          o.print(
            "no baud rate produced readable text; check the device, the cable, and that it is printing",
          );
          return 1;
        }
        baud = best.baud;
        o.print(`using ${String(baud)} baud`);
      } else {
        baud = o.baud;
      }
      o.print(`capturing ${String(o.minutes)} min from ${o.port} at ${String(baud)} baud ...`);
      bytes = await readSerial(o.port, baud, ms);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    o.print(`cannot read the port: ${msg}`);
    if (/lock|busy|resource|temporarily|EAGAIN/i.test(msg)) {
      o.print(
        "the daemon probably holds this port. Run again with --from-socket /run/muonhub/raw.sock to read its raw mirror.",
      );
    }
    return 1;
  }
  o.print("\nhex dump (first 512 bytes):");
  o.print(hexDump(bytes));
  o.print("");
  o.print(formatAnalysis(analyzeCapture(bytes)));
  if (o.out !== undefined) {
    writeFileSync(o.out, bytes);
    o.print(
      `\nfixture written: ${o.out} (${String(bytes.length)} raw bytes${baud === null ? "" : `, ${String(baud)} baud`})`,
    );
  }
  return 0;
}
