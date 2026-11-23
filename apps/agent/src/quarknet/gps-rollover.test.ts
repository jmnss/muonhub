import { createVirtualQuarkNet } from "@muonhub/simulator";
import { describe, expect, it } from "vitest";
import { TriggerAssembler } from "./assembler.js";
import type { AssembledTrigger } from "./assembler.js";
import { CpldClock } from "./clock.js";
import { eventGpsTimeMs } from "./gps-time.js";
import { decodeEventLine } from "./words.js";

const TWO32 = 2 ** 32;

describe("event GPS times across a CPLD counter rollover (spec 0093 CA2)", () => {
  it("are non-null once the clock is measured and strictly increasing across the 32-bit rollover", async () => {
    let now = 1_800_000_000_000;
    // The counter wraps 4 s into the run; the 1PPS word wraps with it.
    const board = createVirtualQuarkNet({
      seed: 11,
      nowMs: () => now,
      gpsValid: true,
      cpldStartTicks: TWO32 - 4 * 25_000_000 - 1_000_000,
      startUtcMs: Date.UTC(2026, 10, 23, 12, 0, 0),
    });
    board.drainLines();
    await board.write("CE\r");

    const clock = new CpldClock();
    const asm = new TriggerAssembler();
    const triggers: { t: AssembledTrigger; hz: number | null; gps: number | null }[] = [];
    const ppsWords: number[] = [];
    for (let s = 0; s < 12; s++) {
      now += 1000;
      for (const text of board.drainLines()) {
        const w = decodeEventLine(text);
        if (!w) continue;
        ppsWords.push(w.pps);
        clock.observe(w.pps, now);
        for (const t of asm.push(w, clock.tickNs)) {
          triggers.push({ t, hz: clock.hz, gps: null });
        }
      }
    }
    for (const t of asm.flush()) {
      triggers.push({ t, hz: clock.hz, gps: null });
    }
    for (const x of triggers) {
      const w = x.t.words[0];
      if (!w) throw new Error("trigger without words");
      x.gps = eventGpsTimeMs(w, x.hz);
    }

    // The run really crosses a rollover, in both the 1PPS word and the trigger counter.
    const pps = ppsWords.filter((_, i) => i === 0 || ppsWords[i] !== ppsWords[i - 1]);
    expect(pps.some((p, i) => i > 0 && p < (pps[i - 1] as number))).toBe(true);
    const trig = triggers.map((x) => x.t.trigger);
    expect(trig.some((p, i) => i > 0 && p < (trig[i - 1] as number))).toBe(true);
    expect(clock.hz).toBeCloseTo(25_000_000, -4);

    // Null only before the clock is measured: a null never follows a non-null.
    const firstMeasured = triggers.findIndex((x) => x.gps !== null);
    expect(firstMeasured).toBeGreaterThanOrEqual(0);
    expect(firstMeasured).toBeLessThan(triggers.length / 2);
    for (const x of triggers.slice(firstMeasured)) expect(x.gps).not.toBeNull();
    for (const x of triggers.slice(0, firstMeasured)) expect(x.hz).toBeNull();

    // Strictly increasing GPS times, including the pair straddling the rollover.
    const gps = triggers.slice(firstMeasured).map((x) => x.gps as number);
    for (let i = 1; i < gps.length; i++) {
      expect(gps[i], `trigger ${i}`).toBeGreaterThan(gps[i - 1] as number);
    }
    const wrapAt = triggers.findIndex(
      (x, i) =>
        i > firstMeasured && x.t.trigger < (triggers[i - 1] as { t: AssembledTrigger }).t.trigger,
    );
    expect(wrapAt).toBeGreaterThan(firstMeasured);
  });
});
