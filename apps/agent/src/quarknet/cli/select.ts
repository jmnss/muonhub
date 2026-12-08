/**
 * Which way the CLI reaches the board (ADR-007: the daemon keeps sole ownership of the port).
 *  - the daemon's socket answers: ask the daemon (mode A). A command that only reads (`status`,
 *    `calibrations` without `--apply`) needs the read-only `control.sock`; every other command needs
 *    the owner-only `qn-control.sock` (ADR-009: only the service user may control the board);
 *  - no daemon, and `--port` or a configuration file that names the source: open the port
 *    in-process, same engine and store (mode B);
 *  - otherwise a clear error. A socket that exists but refuses us is never a reason to open the
 *    port: the daemon is probably running and holds it.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG_PATH } from "../../config.js";

/**
 * The configuration of the QuarkNet commands: `--config`, then `MUONHUB_AGENT_CONFIG`, then the
 * system file of an installed agent, then the user's own `~/.config/muonhub/agent.json`.
 */
export function quarkNetConfigPath(
  explicit: string | undefined,
  o: { env?: NodeJS.ProcessEnv; home?: string; exists?: (path: string) => boolean } = {},
): string {
  const env = o.env ?? process.env;
  const exists = o.exists ?? existsSync;
  const chosen = explicit ?? env["MUONHUB_AGENT_CONFIG"];
  if (chosen !== undefined) return chosen;
  const user = join(
    env["XDG_CONFIG_HOME"] ?? join(o.home ?? homedir(), ".config"),
    "muonhub",
    "agent.json",
  );
  return !exists(DEFAULT_CONFIG_PATH) && exists(user) ? user : DEFAULT_CONFIG_PATH;
}

export type SocketProbe = "answers" | "absent" | "denied";

export type CliMode =
  { mode: "daemon" } | { mode: "standalone"; port?: string } | { mode: "error"; message: string };

const NO_PERMISSION =
  "no permission to use the daemon's control socket: the daemon owns the board, and only its service user may control it. Run `sudo -u <service user> muonhub-agent quarknet ...` (the user the service runs as). The port is not opened directly because the daemon holds it";

export function chooseMode(o: {
  /** The read-only `control.sock`. */
  probe: SocketProbe;
  /** The owner-only `qn-control.sock`; needed only when `needsWrite`. */
  writeProbe?: SocketProbe | undefined;
  /** Does the command change the board or the store? */
  needsWrite?: boolean | undefined;
  port?: string | undefined;
  /** The user's own configuration file names the source, so `--port` is not needed. */
  configuredSource?: boolean | undefined;
}): CliMode {
  const write = o.needsWrite === true;
  const probe = write ? (o.writeProbe ?? "absent") : o.probe;
  if (probe === "answers") return { mode: "daemon" };
  if (probe === "denied" || (o.probe === "denied" && write)) {
    return { mode: "error", message: NO_PERMISSION };
  }
  if (write && o.probe === "answers") {
    return {
      mode: "error",
      message:
        "a daemon answers on control.sock but its board-control socket (qn-control.sock) is absent: the daemon is not a QuarkNet agent or is an older version. The port is not opened directly because the daemon holds it",
    };
  }
  if (o.port !== undefined && o.port !== "") return { mode: "standalone", port: o.port };
  if (o.configuredSource === true) return { mode: "standalone" };
  return {
    mode: "error",
    message:
      "no running daemon answers on its control socket; to talk to the board directly pass --port <serial device> (and --config <file>), with the daemon stopped",
  };
}
