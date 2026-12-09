import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../archive.js";
import { sessionsShown } from "./archive-commands.js";

const T = Date.UTC(2026, 11, 8, 20);
const s = (o: Partial<SessionSummary>): SessionSummary => ({
  id: "x",
  purpose: "science",
  startedAt: T,
  endedAt: T + 3_600_000,
  endReason: "agent stopped",
  config: {} as SessionSummary["config"],
  minutes: 0,
  coincidences: 0,
  triggers: 0,
  ...o,
});

describe("sessionsShown", () => {
  it("never hides a science session that ran without a complete minute: that is a fault", () => {
    const night = s({ id: "night", endedAt: T + 10 * 3_600_000, triggers: 400_000 });
    const cal = s({ id: "cal", purpose: "calibration", triggers: 5000 });
    const blip = s({ id: "blip", endedAt: T + 20_000, triggers: 3 });
    const good = s({ id: "good", minutes: 60, coincidences: 50_000, triggers: 50_000 });
    const { shown, hidden } = sessionsShown([night, cal, blip, good], false);
    expect(shown.map((x) => x.id)).toEqual(["night", "good"]);
    expect(hidden).toBe(2);
    expect(sessionsShown([night, cal, blip, good], true).shown).toHaveLength(4);
  });
});
