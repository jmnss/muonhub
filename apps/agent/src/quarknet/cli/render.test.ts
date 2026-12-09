import { describe, expect, it } from "vitest";
import type { QnStatus } from "../agent.js";
import type { PlateauPoint } from "../calibration/plateau.js";
import {
  parseHvPrompt,
  renderCalibrations,
  renderHvInstructions,
  renderResponse,
  renderScalerPoint,
  renderStatus,
  renderSuggestion,
  renderThresholdSuggestion,
} from "./render.js";

function status(over: Partial<QnStatus> = {}): QnStatus {
  return {
    version: "t",
    deviceId: "qn",
    now: 1_700_000_100_000,
    startedAt: 1_700_000_000_000,
    connection: "connected",
    phase: "running",
    session: {
      id: "sess-1",
      purpose: "science",
      startedAt: 1_700_000_050_000,
      config: {
        activeChannels: [0, 1],
        fold: 2,
        gateTicks: 12,
        thresholdsMv: { "0": 300, "1": 400, "2": 0, "3": 0 },
        statusIntervalMin: 1,
        origin: "default",
      },
    },
    clock: { hz: 25_000_012, offsetMs: null, source: null },
    gps: { valid: false, satellites: 2 },
    timing: { timedTriggers: 0, untimedTriggers: 5, reason: "no valid GPS time" },
    lastMinute: null,
    lastScalers: {
      sessionId: "sess-1",
      interval: {
        startMs: 1_700_000_040_000,
        endMs: 1_700_000_100_000,
        s: [1200, 900, 0, 0, 36],
        source: "ST",
        resetBefore: true,
      },
      ratesPerMin: [1200, 900, 0, 0, 36],
      sigmaPerMin: [34.64, 30, 0, 0, 6],
    },
    lastError: null,
    conditions: [],
    triggers: 5,
    orphanLines: 1,
    discardedMinutes: 0,
    gapMinutes: 2,
    lateItems: 3,
    lateMinutes: [],
    rawLinesLost: 0,
    duplicateMinutes: 0,
    counterAnomalies: 0,
    malformedLines: 0,
    maintenanceMode: false,
    ...over,
  };
}

function point(over: Partial<PlateauPoint> = {}): PlateauPoint {
  return {
    x: 0,
    seconds: 60,
    requestedSeconds: 60,
    singles: [255, 16, 0, 0],
    coincidences: 9,
    ratePerMin: 9,
    sigmaPerMin: 3,
    singlesPerMin: [255, 16, 0, 0],
    singlesSigmaPerMin: [15.97, 4, 0, 0],
    accidentalPerMin: 0.002,
    interval: { hostSeconds: 60, cpldSeconds: 59.98, method: "host" },
    warnings: [],
    ...over,
  };
}

describe("renderStatus", () => {
  it("shows session, config, clock, GPS, rates with sigma and the counters", () => {
    const t = renderStatus(status());
    expect(t).toContain("science");
    expect(t).toContain("channels 0, 1");
    expect(t).toContain("2-fold");
    expect(t).toContain("120 ns"); // 12 ticks x 10 ns
    expect(t).toMatch(/ch0\s+300 mV/);
    expect(t).toContain("25000012");
    expect(t).toMatch(/GPS: not valid, 2 satellites/);
    expect(t).toMatch(/S0\s+1200\s+1200\.0 ± 34\.6/);
    expect(t).toMatch(/gaps 2/);
    expect(t).toMatch(/late 3/);
    expect(t).toMatch(/orphans 1/);
    expect(t).toContain("Last error: none");
    expect(t).not.toContain(String.fromCharCode(27)); // no colour codes
  });

  it("says plainly when there is no session, no scaler line and an error", () => {
    const t = renderStatus(
      status({
        session: null,
        lastScalers: null,
        phase: "error",
        lastError: {
          at: 1_700_000_090_000,
          code: "quarknet-start-failed",
          message: "no reply to DS",
        },
      }),
    );
    expect(t).toContain("No session is running");
    expect(t).toContain("No scaler line has arrived yet");
    expect(t).toContain("quarknet-start-failed");
    expect(t).toContain("no reply to DS");
  });

  it("labels running totals instead of inventing rates", () => {
    const base = status();
    const t = renderStatus(
      status({
        lastScalers: {
          ...(base.lastScalers as NonNullable<QnStatus["lastScalers"]>),
          ratesPerMin: null,
          sigmaPerMin: null,
        },
      }),
    );
    expect(t).toContain("running totals");
    expect(t).not.toMatch(/ ± 34/);
  });
});

describe("renderScalerPoint", () => {
  it("prints hex and decimal counts, rate per minute with sigma, accidentals and both intervals", () => {
    const t = renderScalerPoint(point());
    expect(t).toMatch(/S0\s+000000FF\s+255\s+255\.0 ± 16\.0/);
    expect(t).toMatch(/S4\s+00000009\s+9\s+9\.0 ± 3\.0/);
    expect(t).toContain("accidental");
    expect(t).toContain("0.002");
    expect(t).toContain("60.00 s");
    expect(t).toContain("59.98 s");
  });

  it("explains a missing CPLD cross-check and lists warnings", () => {
    const p = point({
      interval: { hostSeconds: 60, method: "host" },
      warnings: ["CPLD time (S5) was not available"],
    });
    const t = renderScalerPoint(p);
    expect(t).toContain("not available");
    expect(t).toContain("Warning: CPLD time (S5) was not available");
  });
});

describe("renderResponse", () => {
  it("renders scalers, thresholds and errors in plain text", () => {
    expect(renderResponse({ type: "thresholds", mv: [300, 400, 0, 0] })).toBe(
      "thresholds: ch0 300 mV, ch1 400 mV, ch2 0 mV, ch3 0 mV",
    );
    expect(renderResponse({ type: "error", command: "XX", text: "Syntax Err?" })).toContain(
      "Syntax Err?",
    );
    expect(renderResponse({ type: "scalers", s: [255, 0, 0, 0, 1], cpldTime: 16 })).toContain(
      "000000FF (255)",
    );
    expect(renderResponse({ type: "text", command: "H1", lines: ["a", "b"] })).toBe("a\nb");
    expect(renderResponse(null)).toBe("(no reply expected)");
  });
});

describe("parseHvPrompt", () => {
  it("reads u, d and voltages in the local styles", () => {
    expect(parseHvPrompt("u")).toEqual({ kind: "undo" });
    expect(parseHvPrompt(" U ")).toEqual({ kind: "undo" });
    expect(parseHvPrompt("d")).toEqual({ kind: "done" });
    expect(parseHvPrompt("done")).toEqual({ kind: "done" });
    for (const s of ["0.85", "0,85", "850 mV", "0.85V"]) {
      const r = parseHvPrompt(s);
      expect(r.kind).toBe("voltage");
      if (r.kind === "voltage") expect(r.volts).toBeCloseTo(0.85, 9);
    }
  });

  it("never turns a bad input into 0: it returns the parser's message", () => {
    for (const s of ["", "abc", "0", "850", "-1"]) {
      const r = parseHvPrompt(s);
      expect(r.kind).toBe("error");
      if (r.kind === "error") expect(r.reason.length).toBeGreaterThan(10);
    }
  });
});

describe("renderHvInstructions / renderSuggestion / renderCalibrations", () => {
  it("states the manual's procedure", () => {
    const t = renderHvInstructions(1, 0, 120);
    expect(t).toContain("0.7");
    expect(t).toContain("0.9");
    expect(t).toContain("0.5");
    expect(t).toContain("1.5");
    expect(t).toContain("multimeter");
    expect(t).toContain("channel 1");
    expect(t).toContain("channel 0");
    expect(t).toContain("120 s");
  });

  it("renders a threshold suggestion with its warnings, or the no-kink advice", () => {
    const none = renderThresholdSuggestion({
      x: null,
      reason: "The singles curve shows no clear noise kink: keep 300 mV.",
      kinkMv: null,
      uncertainty: null,
      slopes: null,
      warnings: [],
    });
    expect(none).toContain("No threshold suggestion");
    expect(none).toContain("no clear noise kink");
    expect(none).not.toContain("plateau");
    const some = renderThresholdSuggestion({
      x: 600,
      reason: "kink at 500 mV",
      kinkMv: 500,
      uncertainty: 50,
      slopes: { steepPerMv: -0.01, shallowPerMv: -0.001 },
      warnings: ["efficiency loss"],
    });
    expect(some).toContain("Suggested threshold: 600 mV");
    expect(some).toContain("kink at 500 mV");
    expect(some).toContain("warning: efficiency loss");
  });

  it("shows the suggestion with its reason, or says there is none yet", () => {
    expect(renderSuggestion(null, "V")).toContain("No plateau");
    const t = renderSuggestion(
      {
        x: 0.9,
        reason: "because",
        plateauFromX: 0.9,
        plateauToX: 1.1,
        pointsInPlateau: 3,
        noiseFromX: null,
        slopePerStep: 0.01,
        slopeUpperPerStep: 0.03,
        uncertainty: 0.05,
      },
      "V",
    );
    expect(t).toContain("0.9 V");
    expect(t).toContain("because");
  });

  it("lists calibrations", () => {
    expect(renderCalibrations([])).toContain("No calibrations");
    const t = renderCalibrations([
      {
        schemaVersion: 2,
        deviceId: "qn",
        version: 3,
        validFrom: Date.UTC(2026, 10, 23, 12),
        parameters: {
          thresholdCh0Mv: { value: 300, unit: "mV", origin: "suggested", locked: false },
          hvCh1V: { value: 0.9, unit: "V", origin: "manual", locked: false },
        },
        authorUid: "x",
        createdAt: Date.UTC(2026, 10, 23, 12),
      },
    ]);
    expect(t).toMatch(/3\s+2026-11-23T12:00:00/);
    expect(t).toContain("ch0 300 mV");
    expect(t).toContain("ch1 0.9 V");
    expect(t).toContain("suggested");
    expect(t).toContain("manual");
  });
});
