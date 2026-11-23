import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../agent.js";
import { AgentConfigSchema, parseConfig, QuarkNetConfigSchema } from "../config.js";
import { buildDaemon } from "../runtime.js";
import { QuarkNetAgent } from "./agent.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configFile(extra: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "mh-qn-"));
  dirs.push(dir);
  mkdirSync(join(dir, "run"));
  const path = join(dir, "agent.json");
  writeFileSync(
    path,
    JSON.stringify({
      stateDir: join(dir, "state"),
      runtimeDir: join(dir, "run"),
      panel: { enabled: false },
      mirror: { enabled: false },
      source: { kind: "virtual", seed: 3 },
      ...extra,
    }),
  );
  return path;
}

describe("runtime picks the agent by device type", () => {
  it("quarknet-6000 builds a QuarkNetAgent that runs and stops on the virtual board", async () => {
    const { daemon } = await buildDaemon(
      configFile({
        deviceType: "quarknet-6000",
        quarknet: { activeChannels: [0, 1], fold: 2 },
      }),
    );
    expect(daemon.agent).toBeInstanceOf(QuarkNetAgent);
    await daemon.start();
    await new Promise((r) => setTimeout(r, 150));
    const a = daemon.agent as QuarkNetAgent;
    expect(a.status().connection).toBe("connected");
    expect(a.localStore.rawLineCount()).toBeGreaterThan(0);
    await daemon.stop();
  });

  it("a CosmicWatch device type still builds the existing Agent", async () => {
    const { daemon } = await buildDaemon(configFile({ deviceType: "munra" }));
    expect(daemon.agent).toBeInstanceOf(Agent);
    await daemon.stop();
  });
});

describe("quarknet configuration", () => {
  it("accepts the LEOPARD example and applies defaults", () => {
    const q = QuarkNetConfigSchema.parse({
      activeChannels: [0, 1],
      fold: 2,
      thresholdsMv: { "0": 650, "1": 925 },
    });
    expect(q).toMatchObject({ statusIntervalMin: 1, maintenanceMode: false });
    const cfg = parseConfig({
      deviceType: "quarknet-6000",
      source: { kind: "serial", path: "/dev/serial/by-id/usb-x" },
      quarknet: { activeChannels: [0, 1], fold: 2 },
    });
    expect(cfg.quarknet?.activeChannels).toEqual([0, 1]);
  });

  it("rejects a fold above the channel count, duplicates, unknown keys and writing commands", () => {
    expect(QuarkNetConfigSchema.safeParse({ activeChannels: [0], fold: 2 }).success).toBe(false);
    expect(QuarkNetConfigSchema.safeParse({ activeChannels: [0, 0] }).success).toBe(false);
    expect(QuarkNetConfigSchema.safeParse({ activeChannel: [0] }).success).toBe(false);
    expect(QuarkNetConfigSchema.safeParse({ startupQueries: ["TL 0 300"] }).success).toBe(false);
    expect(QuarkNetConfigSchema.safeParse({ startupQueries: ["DG", "TL"] }).success).toBe(true);
    expect(QuarkNetConfigSchema.safeParse({ thresholdsMv: { "0": 5000 } }).success).toBe(false);
  });

  it("quarknet settings need the quarknet-6000 device type", () => {
    expect(() =>
      parseConfig({
        deviceType: "munra",
        source: { kind: "virtual" },
        quarknet: { fold: 2 },
      }),
    ).toThrow(/quarknet-6000/);
    expect(AgentConfigSchema.safeParse({ source: { kind: "virtual" } }).success).toBe(true);
  });
});
