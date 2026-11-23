/**
 * Local control sockets of the runtime directory (0750, group muonhub). Unix sockets only, never
 * TCP, so no browser reaches them; access is decided by the file permissions.
 *  - `control.sock` (mode 0660, group muonhub): READ-ONLY. `/status.json` for `muonhub-agent status`
 *    and, for a QuarkNet daemon, the read-only `/quarknet/*` queries (status, hv, calibrations).
 *    Any group member may read; nothing here changes the board or the store (ADR-009).
 *  - `qn-control.sock` (mode 0600, owner = the service user only; QuarkNet daemons only): every
 *    mutating route of the QuarkNet CLI (console, scalers, scans, HV, calibration apply). Reached
 *    with `sudo -u <service user> muonhub-agent quarknet ...` (control-quarknet.ts).
 */
import { chmodSync, existsSync, statSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { QnOps } from "../quarknet/ops.js";
import type { Reporter } from "../reporter.js";
import type { AgentStatus } from "../status.js";
import { handleQuarkNetRoute } from "./control-quarknet.js";

export class ControlServer {
  private servers: Server[] = [];

  constructor(
    private readonly o: {
      path: string;
      /** The owner-only socket of the mutating QuarkNet routes (default: none). */
      quarknetPath?: string | null;
      status: () => AgentStatus;
      reporter: Reporter;
      /** The QuarkNet operations of the CLI (only a QuarkNet daemon has them). */
      quarknet?: QnOps;
    },
  ) {}

  start(): Promise<void> {
    const readOnly = this.listen(this.o.path, 0o660, (req, res) => {
      if (req.method === "GET" && req.url === "/status.json") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(this.o.status()));
      } else if (
        this.o.quarknet !== undefined &&
        handleQuarkNetRoute(this.o.quarknet, req, res, "read")
      ) {
        return;
      } else {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      }
    });
    const qnPath = this.o.quarknetPath ?? null;
    const qn = this.o.quarknet;
    if (qnPath === null || qn === undefined) return readOnly;
    return readOnly.then(() =>
      this.listen(qnPath, 0o600, (req, res) => {
        if (!handleQuarkNetRoute(qn, req, res, "all")) {
          res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        }
      }),
    );
  }

  /** Listens on a Unix socket whose file never exists with wider permissions than `mode`. */
  private listen(
    path: string,
    mode: number,
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<void> {
    return new Promise((resolve) => {
      try {
        if (existsSync(path) && statSync(path).isSocket()) unlinkSync(path);
      } catch (error) {
        this.fail(error);
      }
      const server = createServer(handler);
      server.on("clientError", (_e, socket) => socket.destroy());
      server.on("error", (error) => {
        this.fail(error);
        resolve();
      });
      // The socket file is created by bind(2) inside listen(), synchronously for a path: a umask
      // that removes every bit outside `mode` makes it owner-restricted from the first instant.
      const previous = process.umask(~mode & 0o777);
      try {
        server.listen(path, () => {
          try {
            chmodSync(path, mode);
          } catch (error) {
            this.fail(error);
          }
          this.servers.push(server);
          resolve();
        });
      } finally {
        process.umask(previous);
      }
    });
  }

  private fail(error: unknown): void {
    this.o.reporter.report("error", "control-socket-error", "control socket failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  async stop(): Promise<void> {
    const servers = this.servers;
    this.servers = [];
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
  }
}
