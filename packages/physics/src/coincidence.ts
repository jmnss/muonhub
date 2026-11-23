/**
 * Coincidence helpers for multi-channel scintillator boards (QuarkNet CRMD 6000, spec 0093).
 * Scientific basis: docs/science/THEORETICAL-FOUNDATION.md §7.
 */

function requireNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be finite and ≥ 0, got ${value}`);
  }
}

/** Coincidence gate width in seconds from a width in nanoseconds. */
export function gateWidthSeconds(gateNs: number): number {
  requireNonNegativeFinite("gateNs", gateNs);
  return gateNs * 1e-9;
}

/**
 * Rate of accidental (chance) coincidences between two independent channels:
 * R_acc = 2·τ·R₀·R₁, with R in 1/s. τ = resolving time: half-width of the |Δt| acceptance;
 * equals the gate width W when the first hit opens a gate of width W. Total window 2τ.
 * The result is in 1/s. Valid when R·τ ≪ 1.
 */
export function accidentalRate(r0PerS: number, r1PerS: number, tauS: number): number {
  requireNonNegativeFinite("r0PerS", r0PerS);
  requireNonNegativeFinite("r1PerS", r1PerS);
  requireNonNegativeFinite("tauS", tauS);
  return 2 * tauS * r0PerS * r1PerS;
}
