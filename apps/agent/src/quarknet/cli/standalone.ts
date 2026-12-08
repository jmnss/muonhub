/**
 * Mode B of the CLI: no daemon, so this process owns the serial port for the length of the command
 * (ADR-007: never at the same time as the daemon; the operating system's port lock refuses a second
 * opener). It builds the same `QuarkNetAgent` the daemon builds (`createQuarkNetAgent`) on the same
 * local SQLite store, so triggers, scalers and calibrations are stored identically.
 *
 * Configuration: the agent configuration file when it exists (`--config`, `MUONHUB_AGENT_CONFIG`
 * or the default path), with `--port` replacing its source. Without a file, `--port` alone is enough
 * and the state goes to `$XDG_STATE_HOME/muonhub` (default `~/.local/state/muonhub`).
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  QUARKNET_DEVICE_TYPE_ID,
  loadConfig,
  parseConfig,
  type AgentConfig,
} from "../../config.js";
import { createLogger } from "../../log.js";
import { Reporter } from "../../reporter.js";
import { createQuarkNetAgent, stateFile } from "../../runtime.js";
import type { QuarkNetAgent } from "../agent.js";
import { QuarkNetOps } from "../ops.js";

export interface StandaloneOptions {
  configPath: string;
  /** Serial device; absent keeps the source of the configuration (used with a virtual board in tests). */
  port?: string | undefined;
  stateDir?: string | undefined;
  /** How long to wait for the start sequence before giving up (default 60 s). */
  startTimeoutMs?: number;
  log: (line: string) => void;
}

export interface Standalone {
  ops: QuarkNetOps;
  agent: QuarkNetAgent;
  config: AgentConfig;
  close(): Promise<void>;
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "muonhub");
}

export async function resolveStandaloneConfig(o: StandaloneOptions): Promise<AgentConfig> {
  let config: AgentConfig;
  if (existsSync(o.configPath)) {
    config = await loadConfig(o.configPath);
  } else if (o.port !== undefined) {
    config = parseConfig({
      deviceType: QUARKNET_DEVICE_TYPE_ID,
      source: { kind: "serial", path: o.port },
      stateDir: defaultStateDir(),
      runtimeDir: defaultStateDir(),
      panel: { enabled: false },
      mirror: { enabled: false },
    });
  } else {
    throw new Error(`cannot read configuration ${o.configPath} and no --port was given`);
  }
  if (config.deviceType !== QUARKNET_DEVICE_TYPE_ID) {
    throw new Error(
      `${o.configPath} is configured for device type "${config.deviceType}", not "${QUARKNET_DEVICE_TYPE_ID}"`,
    );
  }
  const baud = config.source.kind === "serial" ? config.source.baud : undefined;
  return {
    ...config,
    ...(o.stateDir === undefined ? {} : { stateDir: o.stateDir }),
    ...(o.port === undefined
      ? {}
      : {
          source: {
            kind: "serial" as const,
            path: o.port,
            ...(baud === undefined ? {} : { baud }),
          },
        }),
  };
}

export async function openStandalone(o: StandaloneOptions): Promise<Standalone> {
  const config = await resolveStandaloneConfig(o);
  if (config.source.kind === "serial" && !existsSync(config.source.path)) {
    throw new Error(
      `the board is not connected: ${config.source.path} does not exist. Check the USB cable ` +
        "(on WSL, attach it from Windows: usbipd attach --wsl --busid <id>).",
    );
  }
  try {
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new Error(
      `cannot use the state directory ${config.stateDir}: ${(e as Error).message}. ` +
        "Run as the service user (sudo -u muonhub ...) or pass --state-dir <dir>.",
      { cause: e },
    );
  }
  const reporter = new Reporter(createLogger({ level: "warn", write: o.log }));
  const { agent, close } = await createQuarkNetAgent(config, reporter);
  o.log(
    `Opening ${agent.supervisor.description} and starting a session (store: ${stateFile(config, "agent.db")}). ` +
      "This sends CD, read-only queries, the configured TL/WC/gate/ST, then CE.",
  );
  await agent.start();
  const deadline = Date.now() + (o.startTimeoutMs ?? 60_000);
  while (agent.status().phase !== "running") {
    const st = agent.status();
    if (Date.now() > deadline || (st.phase === "error" && st.lastError !== null)) {
      const why =
        st.lastError?.message ??
        reporter
          .list()
          .map((c) => `${c.code}: ${c.message}`)
          .join("; ");
      await agent.stop().catch(() => undefined);
      close();
      throw new Error(
        `the board did not start a session (${st.connection}/${st.phase}): ${why || "no answer"}. ` +
          "If the daemon is running it holds the port: use the control socket instead (stop nothing, drop --port).",
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    ops: new QuarkNetOps(agent),
    agent,
    config,
    close: async () => {
      await agent.stop();
      close();
    },
  };
}
