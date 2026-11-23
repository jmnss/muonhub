/**
 * Voltage typed by the user at the calibration prompt (spec 0093 FR4, Review Focus 5).
 * The human reads the multimeter at the power distribution box and may type it in the local style:
 * `0,85`, `850 mV`, `0.85V`. Unambiguous forms are accepted and normalised to volts; everything
 * else is rejected with a message. A bad input is never turned into 0.
 */

/** The manual's control range of the HV potentiometer, in volts (shown in messages). */
export const HV_RANGE_V = { min: 0.5, max: 1.5 } as const;
/** Largest value accepted: the control range plus a margin for an over-read. */
export const HV_ACCEPT_MAX_V = 2.0;

export type VoltageParse = { ok: true; volts: number } | { ok: false; reason: string };

const FORMAT_HINT = 'examples: "0.85", "0,85 V", "850 mV"';
const RANGE_HINT = `expected a voltage between ${String(HV_RANGE_V.min)} and ${String(HV_RANGE_V.max)} V (the HV control range)`;

const NUMBER = /^(\d+(?:[.,]\d+)?|[.,]\d+)\s*(mV|V)?$/i;

export function parseVoltageInput(input: string): VoltageParse {
  const s = input.trim();
  if (s === "") return { ok: false, reason: `Nothing was typed; ${RANGE_HINT} (${FORMAT_HINT}).` };
  const m = NUMBER.exec(s);
  if (m === null) {
    return {
      ok: false,
      reason: `"${s.slice(0, 40)}" is not a voltage I can read (${FORMAT_HINT}); ${RANGE_HINT}.`,
    };
  }
  const value = Number((m[1] ?? "").replace(",", "."));
  const unit = (m[2] ?? "").toLowerCase();
  if (!Number.isFinite(value)) {
    return { ok: false, reason: `"${s.slice(0, 40)}" is not a finite number; ${RANGE_HINT}.` };
  }
  const volts = unit === "mv" ? value / 1000 : value;
  if (volts <= 0) return { ok: false, reason: `A voltage of 0 is not valid here; ${RANGE_HINT}.` };
  if (volts > HV_ACCEPT_MAX_V) {
    const hint =
      unit === "" && value >= 100
        ? ` If you meant ${String(value)} mV, type the unit ("${String(value)} mV").`
        : "";
    return {
      ok: false,
      reason: `${String(volts)} V is out of range; ${RANGE_HINT}.${hint}`,
    };
  }
  return { ok: true, volts };
}
