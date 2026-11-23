/**
 * Which way the CLI reaches the board (ADR-007: the daemon keeps sole ownership of the port).
 *  - the daemon's control socket answers: ask the daemon (mode A);
 *  - no daemon and `--port` given: open the port in-process, same engine and store (mode B);
 *  - otherwise a clear error. A socket that exists but refuses us is never a reason to open the
 *    port: the daemon is probably running and holds it.
 */
export type SocketProbe = "answers" | "absent" | "denied";

export type CliMode =
  { mode: "daemon" } | { mode: "standalone"; port: string } | { mode: "error"; message: string };

export function chooseMode(o: { probe: SocketProbe; port?: string | undefined }): CliMode {
  if (o.probe === "answers") return { mode: "daemon" };
  if (o.probe === "denied") {
    return {
      mode: "error",
      message:
        "the daemon's control socket exists but cannot be used (no permission: run with sudo or add yourself to group muonhub; or the daemon does not answer). The port is not opened directly because the daemon holds it",
    };
  }
  if (o.port !== undefined && o.port !== "") return { mode: "standalone", port: o.port };
  return {
    mode: "error",
    message:
      "no running daemon answers on its control socket; to talk to the board directly pass --port <serial device> (and --config <file>), with the daemon stopped",
  };
}
