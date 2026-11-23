/**
 * Which way the CLI reaches the board (ADR-007: the daemon keeps sole ownership of the port).
 *  - the daemon's socket answers: ask the daemon (mode A). A command that only reads (`status`,
 *    `calibrations` without `--apply`) needs the read-only `control.sock`; every other command needs
 *    the owner-only `qn-control.sock` (ADR-009: only the service user may control the board);
 *  - no daemon and `--port` given: open the port in-process, same engine and store (mode B);
 *  - otherwise a clear error. A socket that exists but refuses us is never a reason to open the
 *    port: the daemon is probably running and holds it.
 */
export type SocketProbe = "answers" | "absent" | "denied";

export type CliMode =
  { mode: "daemon" } | { mode: "standalone"; port: string } | { mode: "error"; message: string };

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
  return {
    mode: "error",
    message:
      "no running daemon answers on its control socket; to talk to the board directly pass --port <serial device> (and --config <file>), with the daemon stopped",
  };
}
