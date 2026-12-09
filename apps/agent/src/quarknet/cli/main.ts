/**
 * `muonhub-agent quarknet <command>`: chooses the mode (daemon control socket, or standalone on
 * `--port`), builds the terminal I/O and runs the command. Thin glue; the logic is in commands.ts.
 */
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG_PATH, loadConfig } from "../../config.js";
import { probeControlSocket } from "../../panel/control-client.js";
import {
  type CliIo,
  runCalibrations,
  runConsole,
  runHv,
  runScalers,
  runStatus,
  runThreshold,
} from "./commands.js";
import { HttpQnClient } from "./http-client.js";
import { QUARKNET_USAGE, parseQuarkNetArgs, type QuarkNetCommand } from "./args.js";
import { renderStatus } from "./render.js";
import { chooseMode } from "./select.js";
import { runRecord, stopSignalHandler } from "./record.js";
import { defaultStateDir, openStandalone, type Standalone } from "./standalone.js";
import { runExport, runSessions } from "./archive-commands.js";
import type { QnOps } from "../ops.js";

const DEFAULT_RUNTIME_DIR = "/run/muonhub";

export function createTerminalIo(): { io: CliIo; close: () => void } {
  const tty = process.stdout.isTTY;
  let rl: ReturnType<typeof createInterface> | null = null;
  let closed = false;
  const lines: string[] = [];
  const waiting: ((l: string | null) => void)[] = [];
  const ensure = (): ReturnType<typeof createInterface> => {
    if (rl !== null) return rl;
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
    rl.on("line", (l) => {
      const w = waiting.shift();
      if (w !== undefined) w(l);
      else lines.push(l);
    });
    const end = (): void => {
      closed = true;
      for (const w of waiting.splice(0)) w(null);
    };
    rl.on("close", end);
    // Ctrl-C at a prompt leaves the prompt (an abort of a running measurement is handled separately).
    rl.on("SIGINT", () => rl?.close());
    return rl;
  };
  let lastStatusAt = 0;
  const io: CliIo = {
    out: (l) => process.stdout.write(l + "\n"),
    err: (l) => process.stderr.write(l + "\n"),
    ask: (q) => {
      const r = ensure();
      const queued = lines.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (closed) return Promise.resolve(null);
      r.setPrompt(q);
      r.prompt();
      return new Promise((resolve) => waiting.push(resolve));
    },
    status: (t) => {
      if (tty) process.stdout.write(`\r${t}   `);
      else if (Date.now() - lastStatusAt >= 10_000) {
        lastStatusAt = Date.now();
        process.stdout.write(t + "\n");
      }
    },
    clearStatus: () => {
      if (tty) process.stdout.write("\r\x1b[K");
    },
    onInterrupt: (fn) => {
      process.on("SIGINT", fn);
      return () => process.off("SIGINT", fn);
    },
  };
  return { io, close: () => rl?.close() };
}

type BoardCommand = Exclude<QuarkNetCommand, { cmd: "record" | "sessions" | "export" }>;

/** Ctrl-C, `kill`, and a closed terminal all end a recording cleanly; a second one leaves at once. */
function onStopSignal(fn: () => void): () => void {
  const handler = stopSignalHandler(fn, (code) => process.exit(code));
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}

async function record(s: Standalone, io: CliIo, minutes: number | undefined): Promise<number> {
  // Writing to a terminal that was closed must not kill the process before the session is ended.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  io.out(renderStatus(await s.ops.status()));
  io.out(
    "\nRecording. One line per complete minute (UTC); the first one within about two minutes. " +
      (minutes === undefined ? "Ctrl-C stops." : `Stops after ${String(minutes)} min (or Ctrl-C).`),
  );
  return runRecord(s.agent, io, { minutes, onStopSignal });
}

async function dispatch(c: BoardCommand, ops: QnOps, io: CliIo): Promise<number> {
  switch (c.cmd) {
    case "status":
      return runStatus(ops, io);
    case "console":
      return runConsole(ops, io, c.send);
    case "scalers":
      return runScalers(ops, io, c.seconds);
    case "threshold":
      return runThreshold(ops, io, c);
    case "hv":
      return runHv(ops, io, c);
    case "calibrations":
      return runCalibrations(ops, io, c.apply);
  }
}

/**
 * The runtime directory from the configuration. Only a MISSING configuration file falls back to
 * the default; a file that cannot be read or parsed is an error (it used to be swallowed, and the
 * CLI then looked for the daemon in the wrong directory).
 */
export async function runtimeDirOf(
  configPath: string,
  fallback: string,
): Promise<{ ok: true; dir: string } | { ok: false; message: string }> {
  try {
    return { ok: true, dir: (await loadConfig(configPath)).runtimeDir };
  } catch (e) {
    const code = (e as { cause?: { code?: unknown } }).cause?.code;
    if (code === "ENOENT") return { ok: true, dir: fallback };
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export async function runQuarkNetCli(
  args: string[],
  env: { configPath: (a: { config?: string }) => string },
): Promise<number> {
  const parsed = parseQuarkNetArgs(args);
  const { io, close } = createTerminalIo();
  if (!parsed.ok) {
    io.err(`${parsed.message}\n${QUARKNET_USAGE}`);
    return 2;
  }
  const a = parsed.value;
  const configPath = env.configPath(a);
  const command = a.command;
  if (command.cmd === "sessions" || command.cmd === "export") {
    // Reading what was recorded needs no board and works while a recording is running.
    try {
      const config = existsSync(configPath) ? await loadConfig(configPath) : null;
      const stateDir = a.stateDir ?? config?.stateDir ?? defaultStateDir();
      return command.cmd === "sessions"
        ? await runSessions(stateDir, io, command.all)
        : await runExport(stateDir, io, { ...command, site: config?.quarknet?.site });
    } catch (e) {
      io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    } finally {
      close();
    }
  }
  // The control socket lives in the runtime directory of the configuration (default /run/muonhub).
  const rd = await runtimeDirOf(configPath, DEFAULT_RUNTIME_DIR);
  if (!rd.ok) {
    io.err(`error: ${rd.message}`);
    close();
    return 1;
  }
  const runtimeDir = rd.dir;
  const socketPath = join(runtimeDir, "control.sock");
  const writeSocketPath = join(runtimeDir, "qn-control.sock");
  // Only `status` and a plain `calibrations` list read; the rest changes the board or the store.
  const needsWrite =
    command.cmd !== "status" && !(command.cmd === "calibrations" && command.apply === undefined);
  const chosen = chooseMode({
    probe: await probeControlSocket(socketPath),
    writeProbe: needsWrite ? await probeControlSocket(writeSocketPath) : undefined,
    needsWrite,
    port: a.port,
    // The system file belongs to the installed service: opening its port needs an explicit --port.
    configuredSource: configPath !== DEFAULT_CONFIG_PATH && existsSync(configPath),
  });
  if (chosen.mode === "error") {
    io.err(`${chosen.message}\n${QUARKNET_USAGE}`);
    return 1;
  }
  let code = 1;
  let standaloneClose: (() => Promise<void>) | null = null;
  try {
    let ops: QnOps;
    if (chosen.mode === "daemon") {
      if (command.cmd === "record") {
        throw new Error("the agent service is already recording (see: quarknet status)");
      }
      ops = new HttpQnClient(socketPath, writeSocketPath);
    } else {
      const s = await openStandalone({
        configPath,
        port: chosen.port,
        stateDir: a.stateDir,
        log: (l) => io.err(l),
      });
      ops = s.ops;
      standaloneClose = s.close;
      if (command.cmd === "record") return await record(s, io, command.minutes);
    }
    code = await dispatch(command, ops, io);
  } catch (e) {
    io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    close();
    if (standaloneClose !== null) {
      await standaloneClose().catch((e: unknown) =>
        io.err(
          `warning: closing the board session failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
  }
  return code;
}
