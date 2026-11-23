# Theoretical and Scientific Foundation of MuonHub

> **Status:** v1 — distilled from the deep research (archived source:
> `docs/archive/planning/research/DEEP-RESEARCH-RESULTS.md`). OFFICIAL scientific basis of the project. Every physics claim in
> the UI, landing, AI, and documentation must be consistent with this document.
> **Review:** the `physicist` reviewer (`.claude/agents/physicist.md`). **Rule:** scientific honesty > marketing.
>
> **Editorial note (2026-10-03):** altitude figures such as "Quito ~2850 m, ~730 hPa" describe central
> Quito. Each station's own altitude and reference pressure come from its metadata and barometer.
> The first station (USFQ campus, Cumbayá) reads ≈ 768 hPa, consistent with ≈ 2.4 km in a tropical
> atmosphere (the ICAO standard atmosphere would give 2.28 km); the USFQ weather station EMA in
> Cumbayá is reported at 2,391 m a.s.l. (Cazorla & Tamayo, ACI Avances 2014). A station's P₀ is its
> own long-term mean pressure; altitude-dependent factors (§0 item 2, §8D) are rescaled per station.

---

## 0. Executive summary (what CANNOT be ignored)

1. **A single SiPM does not classify particles.** A muon, electron, and gamma (via Compton) produce
   indistinguishable pulses (all are MIP, ~2 MeV). Reporting "muon detected" per event is
   **speculation**. → The correct wording: **"Integral rate of charged particles" / "MIP-type event rate"**.
2. **Muons dominate statistically** (~75–80% of the charged flux at sea level), so the *aggregate
   curve* is indeed driven by muons — but that dominance **decreases at altitude**
   (Quito/Andes), where the soft and hadronic component is larger — per station: ≈ 5–9× the
   sea-level value at 730 hPa (central Quito), ≈ 4.0–6.7× at 768 hPa (USFQ campus; see §8D).
3. **Mandatory corrections before speaking of "cosmic signal":** dead time +
   barometric (**local** coefficient, not universal) + thermal.
4. **One minute is too noisy** (Poisson: a 25 cm² device at ≈ 2.4 s⁻¹ gives ≈ 144 counts/min,
   an error of ≈ 8.3 % per minute, ≈ 1.08 % per hour). Anomalies require integration over
   **many hours** (≈ 11.6 h for 100k counts) and **≥3σ persistent** thresholds.
5. **Ecuador's unique advantage:** geomagnetic cutoff rigidity **≈12–13 GV** (among the highest
   on Earth; the global maximum ≈17 GV lies over Southeast Asia) → filters low-energy solar
   noise; Andean data is pure galactic signal, scarce globally.

---

## 1. Primary cosmic rays and atmospheric cascades

- **Primaries:** ~89% protons, ~9% alpha particles, ~2% heavy nuclei/electrons (PDG).
  Origin: solar (SEP, MeV–GeV), galactic (GCR, supernovae, Fermi acceleration) and
  extragalactic/AGN (>10¹⁸ eV).
- **Spectrum:** power law `dN/dE ∝ E⁻²·⁷` up to the "knee" (~10¹⁵ eV). MuonHub
  interacts with secondaries from primaries of **10¹⁰–10¹² eV**.
- **Cascade (Extensive Air Shower):** a primary collides at 15–20 km and generates three
  components:
  - **Hadronic** (p, n, π, K) — core, attenuates quickly (Λ ≈ 110–148 g/cm²).
  - **Electromagnetic** (e⁺e⁻, γ) — from π⁰→γγ decay, Heitler model.
  - **Muonic (penetrating)** — from decay of π±/K± that did not re-collide.
- **At sea level** (X≈1033 g/cm²): the charged flux is **dominated by muons (75–80%)**.
  **At Andean altitude** (Quito ~2850 m, ~730 hPa) absorption is incomplete: denser and
  mixed flux (more secondary electrons and gammas) → muonic dominance decreases.

→ **MuonHub implication:** the language must distinguish "charged particle" from "muon"; the
degree of muonic dominance depends on the site (altitude) and must be declared.

---

## 2. The atmospheric muon

- **What it is:** lepton, charge ±1e, spin ½, mass **105.66 MeV/c²** (~207× the electron). Does
  not interact via the strong force; only EM and weak.
- **Production:** `π⁺→μ⁺+ν_μ`, `π⁻→μ⁻+ν̄_μ` (branching ~99.9%).
- **Energy/flux:** mean energy at surface **~4 GeV**; vertical integral flux
  **~1 muon·cm⁻²·min⁻¹** (horizontal detector).
- **Angular dependence:** `I(θ) ≈ I₀·cos²θ` (an inclined muon traverses more atmosphere
  `X/cosθ` → more energy loss and higher decay probability).
- **Time dilation (educational pillar):** τ₀ = 2.197 µs ⇒ classically only ~660 m. With
  γ≈38 (4 GeV muon), τ≈83.6 µs and range ~25 km → that is why they reach the surface. **Direct
  empirical proof of Special Relativity.**

---

## 3. Detection physics (CosmicWatch hardware)

- **Hardware:** plastic scintillator (polystyrene/PVT, ~5×5×1 cm³) + **SiPM** (Hamamatsu
  S13360 / SensL C-series). 10-bit ADC (v2) / 12-bit (v3X). (Axani et al. 2018; v3X 2025).
- **Energy loss (Bethe-Bloch):** `−⟨dE/dx⟩` with minimum at β·γ≈3–4 → **MIP**. Cosmic
  muons (>1 GeV) are MIP.
- **Typical deposit:** MIP ≈ 1.5–2.0 MeV·g⁻¹·cm² × ρ(~1 g/cm³) × 1 cm ⇒ **~2.0 MeV**.
- **Scintillation→signal:** ionization excites fluorophores → photons ~400 nm → internal
  reflection → SiPM in Geiger mode (gain ~10⁶) → pulse.
- **Conditioning:** peak-detector "stretches" the pulse (ns→~100 µs) so the ADC can read it.
  Calibration (polynomial) ADC→mV. **Saturation ~180–200 mV** (very large deposits "blind"
  the amplitude → ceiling value).

→ **MuonHub implication:** `sm/sx/sn` (mV) reflect deposited energy with a saturation ceiling;
document this in tooltips. The amplitude spectrum is the rich physical observable (§5).

---

## 4. Dead time and rate correction (MANDATORY)

- **Measured dead fraction (preferred):** devices that report a cumulative dead-time counter give
  the dead fraction directly, `f = Δdead / Δt` between two lines (counter increment over the
  device-clock span), and the corrected rate is `R_true = R_measured / (1 − f) = N / T_live`.
  A decrease of the counter or of the device clock is a reset, never a fraction.
- **τ model (fallback only):** when no counter exists but a documented dead time per event does —
  v2 ≈ **50 ms** (very large!), v3X ≈ **400 µs** (Axani 2025, arXiv:2508.12111) — the
  non-paralyzable correction is

  `R_real = R_measured / (1 − R_measured · τ_DT)`

  (undefined for `R·τ ≥ 1`: reported as invalid, never as a number).
- Unknown hardware: no correction is applied and the rate is labelled *uncorrected*; assuming 50 ms
  at ≈ 2.4 s⁻¹ for a true ≈ 0.4 ms device would inflate its rate by ≈ 13.5 %.
- Ignoring dead time causes systematic underestimates (especially at high-rate Andean sites)
  and ruins the barometric calculation.

→ **MuonHub implication:** `packages/physics` MUST apply this correction, preferring the measured
dead fraction (`liveSource: "counter"`) over the τ model (`"tau"`); τ_DT is device-type metadata.

---

## 5. Critical limitation of the individual detector (scientific honesty)

- **MIP indistinguishability:** a 15 MeV electron and a 4 GeV muon deposit **the same
  ~2 MeV** crossing 1 cm → their pulses in mV overlap. **Impossible to separate with 1 SiPM.**
- **Gamma contamination:** ambient γ rays (K-40, Th-232, radon) do not ionize directly,
  but via **Compton scattering** produce recoil electrons that do generate pulses
  (broadening the low/mid channels).
- **No directionality or primary energy** with a single scintillator.

**What IS defensible to report:**
- **Integral rate of charged particles** / **MIP-type event rate** (with declared
  amplitude threshold).
- **Aggregate** inference: muonic dominance (75–80% at sea level) implies that *fluctuations*
  in the rate track galactic muons (e.g., a Forbush decrease is visible).
- **Never** label an individual event as "muon" with certainty.

→ **MuonHub implication:** honest labelling. The dashboard uses "charged particles /
MIP-type" + uncertainty; "muon" only in aggregate context or with coincidence (§7).

---

## 6. Amplitude spectrum (deposited energy)

The amplitude histogram aggregated from an individual detector shows 3 structures:
1. **Thermal noise / sub-threshold** (SiPM dark count, soft gammas) — filtered (e.g.
   `ADC>30` or dynamic trigger).
2. **Landau distribution** — wide asymmetric peak; the **MPV** (most probable value)
   corresponds to the ~2 MeV of the MIP.
3. **Landau tail (high energy)** — diagonal tracks (larger Δx), multiple showers,
   delta rays.

→ **MuonHub implication:** the **amplitude/Landau spectrum is a first-class chart**
with log scale and the MPV marked. It is the closest to honest "energy physics".

---

## 7. Coincidence and muon telescopes (evolution)

- Stack 2+ detectors + (optional) absorber (Pb/steel); logical **AND** gate in
  a time window (ns by hardware; ~10 ms by software/timestamps).
- **Benefits:** with an absorber, muon purity **>99%** (the absorber purges the soft component; without one the soft component contributes), thermal noise rejection
  (accidental coincidence rate v3X ~4.5×10⁻⁵ Hz), and **directionality** (acceptance cone →
  East-West anisotropy).

→ **MuonHub implication:** a coincidence assembly (two or more stacked devices) enables reporting
"muons" rigorously and with directionality. The v6 domain model represents it as an Assembly
(ADR-004); the data model is specified in milestone M1.

### 7.1 Expected coincidence rate of two stacked paddles — **Proposed — corrected after physicist review (open items O1, O2)**

**Status: corrected after physicist review (2026-11-23); the consistency verdict is NOT enabled until open items O1 (Λ from BESS spectra) and O2 (soft-component fraction S, or an absorber requirement) are sourced and re-reviewed.**

Scope: a two-channel coincidence board (QuarkNet CRMD 6000) with two identical, horizontal,
vertically aligned rectangular scintillator paddles of area `A` (side lengths `a × b`) separated by
`d` (centre to centre of the active volumes; both in cm). The quantity is an **expected coincidence
rate (muon model, M1–M8)** to compare with the measured coincidence rate; it is never called a
"muon rate". Agreement supports an **aggregate muon rate inference**; it never labels an individual
coincidence as a muon (§5, AGENTS.md guardrail 3).

**Model (assumptions M1–M8).**

- **M1 — Flux model.** Hard component of the sea-level cosmic-ray muon intensity,
  `I(θ) = I₀·cosⁿθ`, θ from the vertical, per unit area normal to the direction, time and solid
  angle, with `n = 2` nominal. **I₀ ∈ [0.0056, 0.0077] cm⁻²·s⁻¹·sr⁻¹** (nominal 0.0070 ≈ 70
  m⁻²·s⁻¹·sr⁻¹, vertical intensity for E > 1 GeV; Particle Data Group, *Review of Particle
  Physics*, "Cosmic rays"). The band is asymmetric (−20 % / +10 %) because the PDG notes that
  recent measurements give a 10–20 % lower normalisation, and a low geomagnetic latitude
  (cutoff Rc ≈ 12–13 GV) lowers it further. The exponent is propagated in the band as
  **n ∈ [1.8, 2.2]** (`cosⁿ⁺²θ = (d/r)ⁿ⁺²`; the effective exponent depends on the energy
  threshold). Cross-check: `I₀·π/2 ≈ 0.66 cm⁻²·min⁻¹` (E > 1 GeV). The often-quoted ≈ 1
  cm⁻²·min⁻¹ is the same muon intensity rounded and including muons below 1 GeV/c (PDG). A stacked
  pair with no absorber also records muons below 1 GeV and part of the soft (electromagnetic)
  component; this model counts neither and is therefore biased low — the band corrects this in M8.
- **M2 — Geometry.** Paddles are perfectly aligned, parallel, uniform, with sharp edges; no
  absorber between them; no edge or light-collection non-uniformity. The centre-to-centre
  separation `d` carries an `O(t/d)` error for paddle thickness `t`.
- **M3 — Straight tracks.** No scattering between the paddles. Low-energy tracks are not excluded
  by the hardware (no absorber); scattering of sub-0.3 GeV tracks is neglected (`O(t/d)` error).
- **M4 — Efficiency.** Per-paddle efficiencies `ε₀`, `ε₁` are **assumed**, each in
  **[0.85, 1.0]** (the coincidence rate scales as `ε₀·ε₁`; same envelope, `[0.7225, 1.0]` for the
  product). The two thresholds differ (650 vs 925 mV), so they are not assumed equal. The measured
  ratio `R_coinc/R_Ch1 = 7.07/10.5 = 0.67` is a data-based check on `ε₁`: a low `ε₁` is what the
  assistant must expose, not hide in the band. Replace by a measured efficiency (three-fold method
  or plateau) when available.
- **M5 — Altitude.** Pressure scaling `f = exp((P₀ − P)/(0.980665·Λ))`, with
  `P₀ = 1013.25 hPa`, `P` the station pressure, and the atmospheric depth in g·cm⁻² obtained as
  `X = P/0.980665` (hPa → g·cm⁻²). `Λ` is an effective attenuation length for the counted
  particles and is only approximately defined; the effective `Λ` decreases with a lower energy
  threshold. **Interim band Λ ∈ [400, 700] g·cm⁻²: reviewer's estimate consistent with §8A, not yet
  tied to a source** (§8A muon β ≈ 0.12–0.24 %/hPa gives `Λ = 100/(|β|·0.980665)` ≈ 425–850). The
  previous 260–500 band is withdrawn: 260 describes the total ionising/soft component. The
  required replacement (**O1**) is the ratio of the BESS spectra at Norikura (2770 m, 742 g·cm⁻²,
  Rc 11.2 GV) and Tsukuba, integrated above the paddle thresholds (~0.2 and ~1 GeV/c)
  (Sanuki et al., arXiv:astro-ph/0205427). The true altitude growth is not a single exponential.
- **M6 — Pressure source.** `P` is chosen in this order, and its source is shown with the band:
  (1) a user-entered reference pressure, or the station long-term mean (STATUS open question 3;
  USFQ ≈ 768 hPa, §8D); (2) else a user-entered altitude `h` (m) through the standard atmosphere
  `P = 1013.25·(1 − 2.25577e-5·h)^5.25588` (2446 m → 751.9 hPa); (3) the board's sensor **only
  once marked calibrated**. The LEOPARD barometer reads 985.5 mbar against ≈ 750–770 hPa expected:
  it is uncalibrated, and at 985.5 hPa `f` would be only 1.04–1.12, so a correct detector would
  read "above". **±10 hPa** is carried into the band (the low edge uses `P + 10`, the high edge
  `P − 10`).
- **M7 — Short-term variations.** Barometric (§8A), thermal (§8B) and diurnal (§8C) modulations of
  a few percent are not included; they are small against the band width.
- **M8 — Non-hard contributions.** The high edge is multiplied by `(1 + s)`, `s ∈ [0, S]`, with
  **S sourced (O2)** (e.g. Grieder, *Cosmic Rays at Earth*, soft/hard ratio versus depth) — or the
  setup must state that **a 5 cm Pb absorber between the paddles is required** for the hard-only
  model. `S` is **not yet sourced**; until then the band is a hard-component lower bound only.

**Acceptance (geometric factor).** For paddle areas `A₁`, `A₂` at separation `d`, with `r` the
distance between a point on paddle 1 and a point on paddle 2 and `cosθ = d/r`:

```
G(a, b, d) = ∬_{A1} ∬_{A2} cos²θ · cosθ₁ · cosθ₂ / r²  dA₁ dA₂  =  ∬∬ d⁴ / r⁶ dA₁ dA₂,
r² = (x₁−x₂)² + (y₁−y₂)² + d²                                              [cm²·sr]
```

(both surface-normal projections equal `cosθ` because the paddles are horizontal; the extra
`cos²θ` is the flux weighting of M1). For identical aligned rectangles the four-fold integral
reduces exactly, by the translation invariance of the integrand, to a two-fold integral over the
offsets `u = |x₁−x₂|`, `v = |y₁−y₂|`:

```
G(a, b, d) = 4 ∫₀^a ∫₀^b (a − u)(b − v) · d⁴ / (u² + v² + d²)³  dv du
```

The rate at sea level with efficiencies `ε₀`, `ε₁` is `R = I₀ · G · ε₀·ε₁` (per second). For a general exponent `n`, `Gₙ = 4 ∫₀^a ∫₀^b (a − u)(b − v) · dⁿ⁺² / (u² + v² + d²)^((n+4)/2) dv du` (`cosⁿ⁺²θ = (d/r)ⁿ⁺²`); `G ≡ G₂`.

*Evaluation.* Numerically with Gauss–Legendre quadrature, 400 × 400 nodes (smooth integrand on a
bounded domain; the result is unchanged to 9 significant digits between 40-node four-fold and
400-node two-fold evaluations). Require `d > 0`. The 400-node quadrature is converged for `d ≥ 0.01 cm` with 30 cm sides (relative
error 2e-7 against an adaptive reference; at `d = 1 cm`, `G = 1367.09293 cm²·sr`: add this as a test
note). An implementation must reproduce the worked example below to a relative tolerance of 1e-6.

*Limits (checks).*

- `d → 0`: `G → A·π/2`, because `∫cos²θ·cosθ dΩ = 2π∫₀^(π/2) cos³θ sinθ dθ = π/2`. Numerically,
  for 30 × 30 cm: `G(d = 0.01 cm) = 1413.25 cm²·sr` against `A·π/2 = 1413.72 cm²·sr`.
  (The limit is approached from below: the finite size of the paddles always reduces `G`.)
- `d → ∞`: `G → A²/d²` (the cos²θ weight tends to 1 and the solid angle to `A/d²`). Numerically,
  30 × 30 cm at `d = 1e4 cm`: `G·d²/A² = 0.99999` (`G = 0.0080999 cm²·sr` vs `A²/d² = 0.0081`).

**Altitude scaling.** `R(P) = I₀ · Gₙ · ε₀·ε₁ · exp((P₀ − P)/(0.980665·Λ))` per second, applied
to the whole rate (`Gₙ` is geometry, not altitude-dependent).

**Result as a band.** `[low, high]` is the product of the extreme combinations: **low** =
`I₀,low · G(n = 2.2) · ε_low² · f(Λ = 700, P + 10)`, **high** =
`I₀,high · G(n = 1.8) · f(Λ = 400, P − 10) · (1 + S)`, with `I₀ ∈ [0.0056, 0.0077]`,
`ε₀·ε₁ ∈ [0.7225, 1]`. The band lists M1–M8 as `assumptions` and shows the source of `P`. It is
**a coarse envelope, not a confidence interval**: no probability is attached to it. Of the
altitude part alone the band is only a factor `exp(ΔX·(1/400 − 1/700)) ≈ 1.33` wide at 750 hPa
(the earlier "≈ 2.8" was `f(260)`, the pressure scaling with the withdrawn Λ); the whole band
(`I₀`, `ε`, `n`, `Λ`, `P`) is wider (×2.8 in the example below).

**Consistency check (NOT enabled until O1 and O2 are closed).** A measured coincidence count `N`
over a **live time** `T` (measured live time preferred, §4; not wall-clock) gives the rate
interval `[(N−k√N)/T, (N+k√N)/T]` with **`k = 2` (≈ 95 % coverage; `±1·√N` is only 68 %), and `k`
is printed**. For `N < 20` use Poisson (Garwood) limits instead; `N = 0` must not give a zero-width
interval (the upper Garwood limit is 3.69 at 95 %). The result is **consistent** if the interval
overlaps the band, **below** if it lies entirely under `low`, **above** if entirely over `high`.
These words say only "consistent / not consistent within uncertainty" with the stated
assumptions. "Not consistent" points to a configuration problem to investigate (threshold, HV,
gate, alignment, efficiency, pressure source), not to a wrong detector; "consistent" does not
validate the detector.

**Accidentals.** `R_acc = 2·τ·R₀·R₁` is right with `τ` the resolving half-window (`|t₀ − t₁| < τ`).
If the first hit opens a gate of width `W`, then `τ = W` (here `W = 100 ns`, total window 200 ns),
with `W` taken from the gate-width registers at **10 ns per count**, not the 40 ns tick. The
`CaptureWindow = GateWidth − PipeLineDelay` (60 ns) says which TMC edges are latched; it is not the
coincidence condition and must not be used as `τ`. Unverified (to be measured with a delayed-cable
or separated-paddle run): quantisation of the gate to the 40 ns tick (80/120 ns) and time-over-
threshold widening; even ×3 in `τ` leaves `R_acc` ~1e-5 of 424 min⁻¹, so "negligible" stands. For
three enabled channels (C0 = 17, Ch0–Ch2, 2-fold): `R_acc = 2τ·Σ_(i<j) R_i R_j` over enabled
channels. Accidentals are computed separately and **subtracted only in a derived, labelled value;
raw counts are never altered (ADR-006)**, or shown next to the measured rate.

**Worked example** (illustrative inputs, **not LEOPARD's paddles**): `a = b = 30 cm`
(`A = 900 cm²`), `d = 10 cm`, `P = 750 hPa`.

| Quantity | Value |
|---|---|
| `G(30, 30, 10)` (`n = 2`) | **993.5090045 cm²·sr** (`A·π/2 = 1413.717`; `A²/d² = 8100`) |
| `G(n = 1.8)` / `G(n = 2.2)` | 1031.470556 / 958.120445 cm²·sr |
| Sea level, `I₀ = 0.0070`, `ε₀ε₁ = 1`, `n = 2` | 6.9545630 s⁻¹ = **417.273782 min⁻¹** |
| Sea level, `I₀` 0.0056–0.0077, `ε₀ε₁` 0.7225–1, `n = 2` | [241.184246, 459.001160] min⁻¹ |
| Sea level band with `n ∈ [1.8, 2.2]` | **[232.593319, 476.539397] min⁻¹** (no `S`) |
| `P = 750 hPa`: depth difference `(1013.25 − 750)/0.980665` | 268.440293 g·cm⁻² |
| `f(Λ = 700)` / `f(Λ = 400)` at 750 hPa | 1.4673912 / 1.9563896 |
| `f(Λ = 700, P+10 = 760)` / `f(Λ = 400, P−10 = 740)` | 1.4461701 / 2.0069048 |
| Band at 750 ± 10 hPa, `n ∈ [1.8, 2.2]`, no `S` (interim Λ) | **[336.369506, 956.369206] min⁻¹** |
| `f` at 768 hPa, `Λ` 700 / 400 | 1.4294144 / 1.8686449 |

These values are numeric illustrations of the interim model; they are not sourced predictions.
LEOPARD accidental rate (not this example): gate 100 ns, `R₀ = 42.3 s⁻¹`, `R₁ = 10.5 s⁻¹` →
`R_acc = 8.883e-5 s⁻¹ ≈ 0.00533 min⁻¹`, negligible against any expected band above.

**Open items.**

1. **O1 — Λ.** Replace the interim `Λ ∈ [400, 700] g·cm⁻²` by the BESS Norikura/Tsukuba integration
   above the paddle thresholds (Sanuki et al., arXiv:astro-ph/0205427).
2. **O2 — Soft component `S`.** Source `S` (soft/hard ratio versus depth) or require a 5 cm Pb
   absorber between the paddles.
3. The `I₀` band and the efficiency envelope are choices to be re-confirmed after O1 and O2.
4. Gate quantisation and ToT widening of `τ`: measure (delayed-cable or separated-paddle run).
5. LEOPARD barometer (985.5 mbar vs ≈ 768 hPa): calibrate before it may be used (M6).

---

## 8. Flux modulations and corrections

### (A) Barometric — the dominant one at surface
`I(P) = I₀·e^(β(P−P₀))` ⇒ linear: `ln(I/I₀) = β(P−P₀)` (β negative: higher pressure, lower
rate). In MuonHub β is expressed in **%/hPa**, so the model is written
`I = I₀·exp((β/100)(P − P₀))`. **β is NOT universal:**

| Station | β (%/hPa) | Reference |
|---|---|---|
| Low latitude (Jeddah, 21.5° N, surface) | ≈ −0.24 ± 0.18 | Maghrabi et al. |
| Antarctic Peninsula (Marambio, 64° S, WCD) | ≈ −0.20 ± 0.03 | LAGO / Santos (2021) |
| Global Muon Detector Network | ≈ −0.12 to −0.17 | De Mendonça et al. (2016) |
| Low latitude/high rigidity (Hong Kong) | ≈ −0.085 | Wang & Lee (1967) |

→ **MuonHub implication:** `packages/physics` calculates **local β by regression** over the
historical data of each node; never assume a fixed β. (See also capability C2 of the archived AI design.)

### (B) Thermal — dual
- **Negative (surface/altitude):** warm air expands → cascade initiates higher →
  muons travel more → more decay → less flux.
- **Positive (deep underground, e.g. IceCube):** lower density → fewer collisions that
  abort pions → more hard muons.
- Fine correction requires vertical profiles (GFS/NCEP).

### (C) Diurnal / seasonal / solar
- Diurnal variation (solar wind anisotropy), seasonal (temperature), and **11-year solar
  cycle** (anticorrelation: solar maximum → fewer GCR).

### (D) Altitude
- Altitude-dependent factors are stated **per station**: central Quito (~2850 m, ~730 hPa):
  hadronic/neutronic flux **≈ 5–9×** the sea-level value; USFQ campus (≈ 768 hPa): scaled to
  **≈ 4.0–6.7×**. Normalize multi-station analyses by the native reference isobar.

### (E) Geomagnetic cutoff rigidity — Ecuador's context
- `R = pc/(ze)` [GV]. Only particles with `R > R_c` (local cutoff rigidity) penetrate.
- Poles: R_c ~1 GV (weak particles enter). **Ecuadorian Andes: R_c ≈ 12–13 GV**
  (among the highest on Earth; the global maximum ≈17 GV corresponds to Doi Inthanon,
  Thailand — Gerontidou et al. 2021; PSNM) → natural filter that purges low-energy solar noise.

→ **MuonHub implication:** main scientific argument:
Ecuadorian data is hard, pristine galactic signal, scarce in Northern Hemisphere networks.

---

## 9. Space weather and events (external correlation)

- **Forbush decreases (FD):** a CME sweeps GCR → sudden asymmetric drop in the
  rate (**1% to ~10%**, depending on latitude), onset within hours, recovery in **days–weeks**.
  Certify by crossing with **NMDB** (neutrons), **NOAA SWPC** (B, Bz, solar wind) and
  **NASA DONKI** (CME/flare catalog).
- **GLE (Ground Level Enhancements):** direct solar protons. **Practically null in
  Ecuador** due to the high cutoff rigidity (~12–13 GV; honesty: do not promise GLE detection
  in the Andes).
- **Geomagnetic storms:** indices **Kp** (3-hourly, 0–9) and **Dst** (hourly, nT) →
  features for AI; can transiently lower R_c.
- **11-year solar cycle:** long-term anticorrelation.

→ **MuonHub implication:** validates and prioritizes external-data correlation (NMDB/NOAA/DONKI/Kp-Dst; milestone M4) and the
muon↔neutron correlation views.

---

## 10. Statistics and "normal values"

- **Poisson:** events are independent; for N counts, `σ ≈ √N`. Relative error
  `√N/N`.
- **One minute is noisy:** for this hardware (25 cm² device at ≈ 2.4 s⁻¹) N ≈ 144/min →
  σ ≈ 12 → error **≈ 8.3 %** per minute, **≈ 1.08 %** per hour (N ≈ 8 640). A weak Forbush (~1%)
  is buried in the per-minute noise.
- **Best practices:** integrate over **hours** (≈ 11.6 h to reach N = 100k) → error ≈ 0.32 %. Define anomaly with
  **≥3σ persistent** thresholds, over an already-corrected rate (dead time + barometric + thermal).
- **Per-stream baseline:** build the "normal" empirically from a solar-quiet historical
  record, after removing thermal-barometric deltas. Do not use a priori formulas.

→ **MuonHub implication:** charts/alerts use long rolling windows; AI respects these
limits (no "anomalies" over one minute). Reinforces C1/C3 of `docs/archive/planning/06-AI-DESIGN.md`.

---

## 11. Defensible AI/ML (summary; detail in `docs/archive/planning/06-AI-DESIGN.md`)

- **Anomaly detection (unsupervised):** Autoencoders, Isolation Forest on the
  multivariate vector (mV, corrected rate, pressure, temperature).
- **Non-linear barometric/thermal correction:** **Gradient Boosting (XGBoost/LightGBM)** instead
  of a static linear β.
- **Forecasting:** ARIMA/SARIMA and LSTM (post-Forbush recovery).
- **Cross-correlation:** clustering/SVM (DBSCAN) against DONKI/NMDB/Kp to date the shock.

→ **MuonHub implication:** the future AI design (after 6.0.0; archived draft:
`docs/archive/planning/06-AI-DESIGN.md`) should adopt XGBoost as the correction approach (C2) and the
Poisson limit as a hard constraint on windows.

---

## 12. Outreach glossary (for landing F3 and tooltips)

Rigorous but accessible versions available in the deep research (section "Glossary"):
**Cosmic ray, Atmospheric cascade, Muon, Time dilation, Plastic scintillator, SiPM,
Barometric correction, Forbush decrease, Geomagnetic cutoff rigidity.** The documentation
agent adapts them to es/en/pt-BR for the educational texts.

---

## 13. References

- Particle Data Group, *Review of Particle Physics* (section Cosmic Rays).
- Axani et al., *The CosmicWatch Desktop Muon Detector* (2018); v3X (2025, arXiv:2508.12111).
- Grieder, *Cosmic Rays at Earth*; Gaisser, *Cosmic Rays and Particle Physics*.
- Heitler, *The Quantum Theory of Radiation* (EM cascade model).
- LAGO Collaboration; Santos (2021) — barometric coefficient, WCD.
- De Mendonça et al. (2016) — Global Muon Detector Network.
- Maghrabi et al. (KAAU) — low-latitude station (Jeddah, 21.5° N); Wang & Lee (1967) — Hong Kong.
- IGRF (International Geomagnetic Reference Field) — cutoff rigidity.
- Gerontidou et al. (2021), "World grid of cosmic ray vertical cut-off rigidity for the last
  decade," *Adv. Space Res.* 67, 2231–2240. https://doi.org/10.1016/j.asr.2021.01.011
- Banglieng et al. / PSNM Collaboration — Princess Sirindhorn Neutron Monitor at Doi Inthanon,
  Thailand (R_c ≈ 17 GV, highest known station); arXiv:2605.15696 and refs therein.
- Maghrabi et al. (2023), "The Role of Atmospheric Pressure, Temperature, and Humidity on
  Cosmic Ray Muons at a Low Latitude Station (KAAU, Jeddah; β ≈ −0.24 ± 0.18 %/hPa),"
  *Int. J. Astron. Astrophys.* 13, 236–258. https://doi.org/10.4236/ijaa.2023.133013
- NMDB (Neutron Monitor Database); NOAA SWPC; NASA DONKI.

> Verify and complete citations (DOI/links) when preparing the scientific article (launch milestone M7).
