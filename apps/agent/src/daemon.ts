/**
 * The daemon = the agent plus its local surfaces (raw mirror, v5 bridge, panel). The surfaces are
 * isolated from acquisition: each one logs and counts its own failures and retries; none of them can
 * stop recording.
 */
import { join } from "node:path";
import type { FramedLine } from "./framing/framer.js";
import { V5Bridge } from "./bridge-v5/bridge.js";
import type { AgentConfig } from "./config.js";
import { RawMirror } from "./mirror/mirror.js";
import { ControlServer } from "./panel/control.js";
import type { QuarkNetPanel } from "./panel/quarknet.js";
import { PanelServer } from "./panel/server.js";
import type { SetupApi } from "./panel/setup.js";
import type { QnOps } from "./quarknet/ops.js";
import type { Reporter } from "./reporter.js";
import type { SourceSupervisor } from "./sources/supervisor.js";
import type { AgentStatus } from "./status.js";
import type { OutboxItem } from "./store/types.js";

/**
 * What the daemon needs from the agent it runs: the CosmicWatch `Agent` and the `QuarkNetAgent`
 * both provide it, so the surfaces (panel, bridge, mirror, control socket) do not care which.
 */
export interface DaemonAgent {
  readonly reporter: Reporter;
  readonly supervisor: Pick<SourceSupervisor, "status" | "description" | "baud">;
  readonly finished: Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  panelStatus(): AgentStatus;
  outbox(): { parked: () => OutboxItem[]; retryAll: () => number };
  registerStatus(name: string, fn: () => unknown): void;
  onRawLine(fn: (line: FramedLine) => void): () => void;
}

export interface DaemonOptions {
  agent: DaemonAgent;
  config: Pick<AgentConfig, "stateDir" | "runtimeDir" | "panel" | "bridge" | "mirror">;
  panelToken: string;
  setup: SetupApi | null;
  /** Test knobs. */
  mirrorSocket?: string | null;
  mirrorLogDir?: string | null;
  /** Control socket path (default `<runtimeDir>/control.sock`); `null` disables it. */
  controlSocket?: string | null;
  /** Owner-only socket of the mutating QuarkNet routes (default `<runtimeDir>/qn-control.sock`). */
  quarknetControlSocket?: string | null;
  /** The QuarkNet operations of the CLI, served on the control socket (QuarkNet daemons only). */
  quarknet?: QnOps;
  /** The QuarkNet pages of the local panel (QuarkNet daemons only). */
  quarknetPanel?: QuarkNetPanel;
  /** Listening descriptor passed by systemd socket activation, if any. */
  panelFd?: number | null;
  panelFailDelayMs?: number;
  retryMs?: number;
}

export class Daemon {
  readonly mirror: RawMirror | null;
  readonly bridge: V5Bridge | null;
  readonly panel: PanelServer | null;
  readonly control: ControlServer | null;

  /** The agent this daemon runs. */
  readonly agent: DaemonAgent;

  constructor(private readonly o: DaemonOptions) {
    const { agent, config } = o;
    this.agent = agent;
    this.mirror = config.mirror.enabled
      ? new RawMirror({
          logDir: o.mirrorLogDir === undefined ? join(config.stateDir, "raw") : o.mirrorLogDir,
          socketPath:
            o.mirrorSocket === undefined ? join(config.runtimeDir, "raw.sock") : o.mirrorSocket,
          reporter: agent.reporter,
        })
      : null;
    this.bridge = config.bridge.enabled
      ? new V5Bridge({
          port: config.bridge.port,
          allowedOrigins: config.bridge.allowedOrigins,
          reporter: agent.reporter,
          serial: () => ({
            connected:
              agent.supervisor.status === "connected" || agent.supervisor.status === "silent",
            port: agent.supervisor.description,
            baud: agent.supervisor.baud,
          }),
          ...(o.retryMs === undefined ? {} : { retryMs: o.retryMs }),
        })
      : null;
    this.panel = config.panel.enabled
      ? new PanelServer({
          port: config.panel.port,
          token: o.panelToken,
          reporter: agent.reporter,
          status: () => agent.panelStatus(),
          outbox: agent.outbox(),
          setup: o.setup,
          ...(o.quarknetPanel === undefined ? {} : { quarknet: o.quarknetPanel }),
          ...(o.panelFd === undefined ? {} : { listenFd: o.panelFd }),
          ...(o.panelFailDelayMs === undefined ? {} : { failDelayMs: o.panelFailDelayMs }),
          ...(o.retryMs === undefined ? {} : { retryMs: o.retryMs }),
        })
      : null;
    const controlPath =
      o.controlSocket === undefined ? join(config.runtimeDir, "control.sock") : o.controlSocket;
    this.control =
      controlPath === null
        ? null
        : new ControlServer({
            path: controlPath,
            quarknetPath:
              o.quarknetControlSocket === undefined
                ? join(config.runtimeDir, "qn-control.sock")
                : o.quarknetControlSocket,
            status: () => agent.panelStatus(),
            reporter: agent.reporter,
            ...(o.quarknet === undefined ? {} : { quarknet: o.quarknet }),
          });
    if (this.bridge !== null) {
      agent.registerStatus("bridge", () => ({
        state: this.bridge?.state,
        clients: this.bridge?.clients,
      }));
    }
    if (this.panel !== null) agent.registerStatus("panel", () => ({ state: this.panel?.state }));
    agent.onRawLine((line) => {
      this.mirror?.write(line.text, line.hostTs);
      this.bridge?.broadcast(line.text, line.hostTs);
    });
  }

  async start(): Promise<void> {
    // The mirror must exist before the first line arrives; bridge and panel only listen. A surface
    // that cannot start logs, shows it in status, and retries — it never prevents recording.
    await this.mirror?.start();
    await this.control?.start();
    this.bridge?.start();
    this.panel?.start();
    await this.o.agent.start();
  }

  /** Resolves when a finite source has ended (virtual detector) or the agent stopped. */
  agentFinished(): Promise<void> {
    return this.o.agent.finished;
  }

  async stop(): Promise<void> {
    await this.o.agent.stop();
    await Promise.allSettled([
      this.panel?.stop(),
      this.bridge?.stop(),
      this.control?.stop(),
      this.mirror?.stop(),
    ]);
  }
}
