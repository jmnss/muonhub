/** Builds the real daemon from the configuration file (serial or virtual source, Firebase provider). */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { v2 as dp } from "@muonhub/data-provider";
import { MUONHUB_VERSION, v2 } from "@muonhub/shared";
import { Agent } from "./agent.js";
import { createSystemClockProbe } from "./clock/clock.js";
import {
  BindingSchema,
  loadConfig,
  QUARKNET_DEVICE_TYPE_ID,
  QuarkNetConfigSchema,
  type AgentConfig,
  type Binding,
} from "./config.js";
import { Daemon } from "./daemon.js";
import { createStatfsProbe, drivesToWatch, wslHostDrive } from "./disk.js";
import { createLogger } from "./log.js";
import { adoptListenFd } from "./panel/activation.js";
import { loadOrCreatePanelToken } from "./panel/token.js";
import { createSetupApi } from "./panel/setup.js";
import { builtinDeviceType } from "./parsing/parser.js";
import { Reporter } from "./reporter.js";
import { createSerialFactory } from "./sources/serial.js";
import { createVirtualFactory } from "./sources/virtual.js";
import type { SourceFactory } from "./sources/types.js";
import {
  createSqliteStore,
  openBetterSqlite,
  openLocalStore,
  openNodeSqlite,
} from "./store/sqlite.js";
import { QuarkNetAgent } from "./quarknet/agent.js";
import { QUARKNET_6000 } from "./quarknet/device-type.js";
import { groupSync } from "./quarknet/durability.js";
import { lockState } from "./quarknet/lock.js";
import { QuarkNetPanel } from "./panel/quarknet.js";
import { QuarkNetOps } from "./quarknet/ops.js";
import { QuarkNetStore } from "./quarknet/store.js";
import { createVirtualQuarkNet } from "@muonhub/simulator";
import type { RefreshTokenSupport } from "./sync/auth.js";
import { createFileCredentialStore } from "./sync/credentials.js";

/** The agent reports the release it belongs to (ADR-008 lockstep), never a hand-kept copy. */
export const AGENT_VERSION: string = MUONHUB_VERSION;

export function stateFile(config: AgentConfig, name: string): string {
  return join(config.stateDir, name);
}

export function loadBinding(config: AgentConfig): Binding | null {
  if (config.binding !== undefined) return config.binding;
  const path = stateFile(config, "binding.json");
  if (!existsSync(path)) return null;
  return BindingSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export async function buildDaemon(
  configPath: string,
  hooks: { onRestartRequested?: () => void } = {},
): Promise<{ daemon: Daemon; config: AgentConfig }> {
  const config = await loadConfig(configPath);
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const logger = createLogger({ level: config.logLevel });
  const reporter = new Reporter(logger);
  const binding = loadBinding(config);
  if ((binding?.deviceTypeId ?? config.deviceType) === QUARKNET_DEVICE_TYPE_ID) {
    return { daemon: await buildQuarkNetDaemon(config, reporter), config };
  }
  const deviceType = builtinDeviceType(
    binding?.deviceTypeId ?? config.deviceType,
    v2.BUILTIN_DEVICE_TYPES,
  );
  const store = await openLocalStore({
    path: stateFile(config, "agent.db"),
    driver: config.storage.driver,
  });

  const factory: SourceFactory =
    config.source.kind === "serial"
      ? createSerialFactory({
          path: config.source.path,
          baud: config.source.baud ?? deviceType.transport.baud,
        })
      : createVirtualFactory({
          preset: config.source.preset,
          seed: config.source.seed,
          speed: config.source.speed,
        });
  const synthetic = config.source.kind === "virtual";

  const fb = config.firebase;
  const provider =
    fb === undefined
      ? null
      : dp.createFirebaseProviderV2({
          apiKey: fb.apiKey,
          projectId: fb.projectId,
          databaseURL: fb.databaseURL,
          sessionRestore: true,
          ...(fb.authDomain === undefined ? {} : { authDomain: fb.authDomain }),
          ...(fb.appId === undefined ? {} : { appId: fb.appId }),
          ...(fb.emulators === undefined
            ? {}
            : {
                emulators: {
                  ...(fb.emulators.auth === undefined ? {} : { auth: fb.emulators.auth }),
                  ...(fb.emulators.firestore === undefined
                    ? {}
                    : { firestore: fb.emulators.firestore }),
                  ...(fb.emulators.database === undefined
                    ? {}
                    : { database: fb.emulators.database }),
                },
              }),
        });
  // The Firebase provider (created with sessionRestore) exports and restores the refresh token.
  const refresh: RefreshTokenSupport | null = provider;
  const credentials = createFileCredentialStore(stateFile(config, "credentials"));

  const agent = new Agent({
    version: AGENT_VERSION,
    deviceType,
    streamId: binding?.streamId ?? null,
    deviceId: binding?.deviceId ?? "unbound",
    store,
    reporter,
    factory,
    provider,
    refresh,
    credentials,
    clockProbe: createSystemClockProbe(),
    diskProbe: createStatfsProbe(config.stateDir),
    silenceWindowMs: config.silenceWindowSec * 1000,
    disk: config.disk,
    holdForClock: !synthetic,
    synthetic,
    bootTimeMs: Date.now() - uptime() * 1000,
  });
  const setup =
    provider !== null && agent.auth !== null
      ? createSetupApi({
          provider,
          auth: agent.auth,
          deviceTypes: v2.BUILTIN_DEVICE_TYPES,
          bindingPath: stateFile(config, "binding.json"),
          onBound: () => hooks.onRestartRequested?.(),
        })
      : null;
  const daemon = new Daemon({
    agent,
    config,
    panelToken: loadOrCreatePanelToken(stateFile(config, "panel-token")),
    setup,
    panelFd: adoptListenFd(),
  });
  return { daemon, config };
}

/**
 * The QuarkNet CRMD 6000 path (spec 0093): its own agent, the same surfaces. Cloud sync is not
 * wired for this device type yet (the shared device-type contract is unchanged), so there is no
 * provider, setup wizard or uploader: everything is recorded locally.
 */
/**
 * The QuarkNet agent of a configuration: serial (or virtual) source, the local SQLite store. Used by
 * the daemon and by the standalone CLI (`muonhub-agent quarknet ... --port`), so both run exactly
 * the same code on the same store.
 */
export async function createQuarkNetAgent(
  config: AgentConfig,
  reporter: Reporter,
): Promise<{ agent: QuarkNetAgent; close: () => void }> {
  const unlock = await lockState(config.stateDir);
  const hostDrive = wslHostDrive();
  const dbPath = stateFile(config, "agent.db");
  const driver =
    config.storage.driver === "better-sqlite3"
      ? openBetterSqlite(dbPath)
      : await openNodeSqlite(dbPath);
  const localStore = createSqliteStore(driver);
  const stopSync = groupSync(driver, (error) =>
    reporter.report("error", "quarknet-checkpoint-failed", "could not sync the local store", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  const store = new QuarkNetStore(driver);
  const binding = loadBinding(config);
  const factory: SourceFactory =
    config.source.kind === "serial"
      ? createSerialFactory({
          path: config.source.path,
          baud: config.source.baud ?? QUARKNET_6000.transport.baud,
        })
      : {
          description: "virtual QuarkNet board",
          baud: null,
          reconnect: false,
          open: () =>
            Promise.resolve(
              createVirtualQuarkNet({
                seed: config.source.kind === "virtual" ? (config.source.seed ?? 1) : 1,
                nowMs: Date.now,
                ...(config.source.kind === "virtual" && config.source.speed !== undefined
                  ? { speed: config.source.speed }
                  : {}),
              }),
            ),
        };
  const agent = new QuarkNetAgent({
    version: AGENT_VERSION,
    deviceId: binding?.deviceId ?? "quarknet",
    localStore,
    store,
    reporter,
    factory,
    config: config.quarknet ?? QuarkNetConfigSchema.parse({}),
    silenceWindowMs: config.silenceWindowSec * 1000,
    synthetic: config.source.kind === "virtual",
    diskProbe: createStatfsProbe(config.stateDir, drivesToWatch(config.disk.watch, hostDrive)),
    disk: config.disk,
  });
  return {
    agent,
    close: () => {
      stopSync();
      localStore.close();
      unlock();
    },
  };
}

async function buildQuarkNetDaemon(config: AgentConfig, reporter: Reporter): Promise<Daemon> {
  const { agent } = await createQuarkNetAgent(config, reporter);
  const ops = new QuarkNetOps(agent);
  return new Daemon({
    agent,
    config,
    panelToken: loadOrCreatePanelToken(stateFile(config, "panel-token")),
    setup: null,
    panelFd: adoptListenFd(),
    quarknet: ops,
    quarknetPanel: new QuarkNetPanel({
      ops,
      onCommand: (fn) => agent.onCommand((t) => fn(t)),
      maintenanceMode: () => agent.maintenanceMode,
    }),
  });
}
