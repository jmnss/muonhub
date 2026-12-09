import { describe, expect, it } from "vitest";
import type { QnStatus } from "../quarknet/agent.js";
import type { AgentStatus } from "../status.js";
import { quarknetBody, statusBody } from "./html.js";

const qn: QnStatus = {
  version: "t",
  deviceId: "d",
  now: 2_000_000,
  startedAt: 1_000_000,
  connection: "connected",
  phase: "error",
  session: {
    id: "sess<1>",
    purpose: "calibration",
    startedAt: 1_500_000,
    config: {
      activeChannels: [0, 1],
      fold: 2,
      gateTicks: 12,
      thresholdsMv: { "0": 300, "1": 400, "2": 1, "3": 1 },
      statusIntervalMin: 1,
      origin: "manual",
    },
  },
  clock: { hz: 25_000_123, offsetMs: -4200, source: "gps" },
  gps: { valid: false, satellites: 0 },
  timing: { timedTriggers: 3, untimedTriggers: 9, reason: "GPS has no valid fix (0 satellites)" },
  lastMinute: null,
  lastScalers: null,
  lastError: { at: 1_900_000, code: "quarknet-start-failed", message: "no reply to <DC>" },
  conditions: [],
  triggers: 12,
  orphanLines: 2,
  discardedMinutes: 1,
  gapMinutes: 4,
  lateItems: 5,
  lateMinutes: [],
  rawLinesLost: 7,
  duplicateMinutes: 1,
  counterAnomalies: 0,
  malformedLines: 6,
  maintenanceMode: false,
};

describe("QuarkNet status block", () => {
  it("shows the phase, session, last error, untimed reason, gaps, late items, orphans, clock and GPS - escaped", () => {
    const html = quarknetBody(qn);
    expect(html).toContain("error");
    expect(html).toContain("sess&lt;1&gt;");
    expect(html).toContain("calibration");
    expect(html).toContain("no reply to &lt;DC&gt;");
    expect(html).toContain("GPS has no valid fix (0 satellites)");
    for (const needle of ["Minutes skipped", "Late items", "Orphan lines", "Raw lines lost"]) {
      expect(html).toContain(needle);
    }
    expect(html).toContain("25.0001 MHz");
    expect(html).toContain("-4.20 s");
    expect(html).toContain("no valid fix, 0 satellites");
    expect(html).not.toContain("<DC>");
  });

  it("statusBody includes the block only for a QuarkNet status", () => {
    const base = {
      version: "v",
      startedAt: 1,
      restarts: 0,
      heldMinutes: 0,
      rawLines: 0,
      parkedAlarm: false,
      streamId: null,
      conditions: [],
      queue: { pending: {}, parked: 0 },
      deviceType: { id: "x", version: 1 },
      device: { label: "device connected", description: "d", baud: null, synthetic: false },
      sync: {
        label: "l",
        signedIn: false,
        paused: false,
        lastSuccessAt: null,
        lastRejected: null,
        rejectedCount: 0,
      },
      live: { droppedLiveBatches: 0, droppedHeartbeats: 0 },
      clock: { synchronized: true, source: "s", offsetMs: 0, holding: false },
      disk: { freeBytes: null, level: "ok" },
      bridge: { state: "off", clients: 0 },
      panel: { state: "off" },
      session: null,
      lastMinute: null,
    } as unknown as AgentStatus;
    expect(statusBody(base)).not.toContain("<h2>QuarkNet</h2>");
    expect(statusBody({ ...base, quarknet: qn })).toContain("<h2>QuarkNet</h2>");
  });
});
