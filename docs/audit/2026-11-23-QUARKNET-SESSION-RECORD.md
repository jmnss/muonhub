# Session record — 2026-11-23 · QuarkNet CRMD 6000 implementation (fork)

Participants: the LEOPARD contributor (fork owner) and the Adjutant. Continues
[`2026-11-18-QUARKNET-SESSION-RECORD.md`](2026-11-18-QUARKNET-SESSION-RECORD.md). Spec 0093 and its
plan: `specs/0093-quarknet-crmd-daq/spec.md`, `docs/product/plans/0093-quarknet-crmd-daq.md`.

## What was decided

1. **Terminator: CR only.** With CR LF the board answers ` Syntax Err?` to every command after the
   first. The capture tool and the controller default to CR.
2. **`WC 00 13` for LEOPARD**, because Ch2 is not connected (the board powers up with `WC` enabling
   channels 0, 1, 2). *Contributor.*
3. **Coordinates zeroed** in the committed `DG` fixture; the format is kept. *Contributor.*
4. **`TL 4 300` is the calibration starting point** (the manual's default). *Contributor.*
5. **Console first, panel second.** The CLI (`quarknet console`, `scalers`, `calibrate`) was built
   and used on the real board before the panel pages. *Contributor.*
6. **Plateau rule:** the first point of a run of at least three points that agree with the running
   mean within 2 sigma, with a 2 % floor. The 1 sigma of the first sketch fails a truly flat curve
   32 % of the time. *Amended the same day* after the lab Ch1 scan (0.70-0.88 V, still rising by
   about 48 %) was called a plateau at 0.725 V, and after the physicist's review of a first fix
   (69faa8f, which still found a plateau on 86 % of simulated straight rises): a run must prove it
   is flat. It must span at least 0.2 V, the 95 % upper bound of its fitted slope must be at most
   5 % per 0.1 V, and no later point may be higher by more than 3 sigma and 5 %. The suggestion is
   about 0.1 V above the plateau start, and the noise flag needs singles to double relative to
   coincidences.
7. **Threshold rule:** the manual's noise kink (chapter 2, Figure 12), by a two-segment fit of
   ln(rate). The plateau rule is wrong for thresholds: on the real Ch0 scan it suggested 300 mV,
   the noisiest setting.
8. **A periodic `ST` inside a calibration point adds its counts** (and calibration sessions set
   `ST 3 255`), so a status report never resets the scalers mid-point.
9. **Physicist review of the §7.1 expectation model: VETO applied.** The consistency verdict stays
   off until open items O1 (Lambda from BESS spectra) and O2 (soft-component fraction, or an
   absorber) are sourced and re-reviewed.
10. **Board control only on an owner-only socket.** `control.sock` (0660) is read-only;
    everything that can change the board or the store uses `qn-control.sock` (0600, service user).
    Found by the security review of the panel and control routes.
11. **Clock for calibration points:** the board's CPLD S5 clock, with host time as the
    cross-check. *Contributor.*
12. **Periodic displays around a point, after the whole-branch reviews:** only displays whose `ST`
    arrived after `RB` are added. An `ST` while `RB` is in flight, or a display whose `ST` and
    `DS` did not pair, discards the point.

## Facts established

- Board: `Qnet2.5 Vers 1.12 Compiled Oct 7 2015`, serial 7010, CP2102 bridge, 115200 baud. **[verified
  by running]**
- The CPLD runs at **25 MHz (40 ns/tick)**: `V3` shows exactly 250 000 000 counts per 10 s. TMC is
  1.25 ns/count; the gate and pipeline registers are 10 ns/count. This resolves the manual's
  apparent contradiction. **[verified by running]**
- Real rates at thresholds 650/925 mV: Ch0 about 2540 per minute, Ch1 about 625, coincidences about
  430 per minute (60 s: 2537 ± 51, 628 ± 25, 424 ± 21). Every assembled trigger had Ch0 and Ch1.
  **[verified by running]**
- Threshold scan of Ch0, 300 to 1000 mV: coincidences flat at about 445 per minute and no noise
  kink in the singles (best bend at 500 mV, slopes not 2x apart). **[verified by running]**
- The board's barometer reads 985 mbar at about 2446 m, where 750 to 770 hPa is expected: apparently
  uncalibrated. **[inference]**
- GPS has no lock (`V`, 0 satellites, date 06/01/80): events carry host time. **[verified by
  running]**
- `H2` is not a command on this firmware; word 15 flag bits differ from the manual's list.
  **[verified by running]**
- Test status at the last full run: see the plan's Task 12 step 2 (not repeated here).

## Artifacts

- Code: `apps/agent/src/quarknet/`, `apps/agent/src/panel/quarknet.ts`, `packages/simulator/src/quarknet/`,
  `packages/physics/src/coincidence.ts`.
- Fixtures: `apps/agent/test-data/quarknet/`. Formats: `docs/science/SERIAL-FORMATS.md` §6.
- User guide: `docs/user-manual/CALIBRATING-A-QUARKNET-DETECTOR.md`.

## Open items

- **HV calibration.** Ch1 against reference Ch0, 0.70-0.88 V: coincidences still rising (about
  48 % across the scan), no plateau yet; saved version 1 (0.735 V, manual) is provisional and must
  not be applied. To do: Ch1 from 0.85 to 1.2 V, then Ch0 against Ch1 over 0.5-1.5 V.
- **Clock source for point intervals:** decided by the contributor — the board's CPLD S5 clock is
  primary, host time the cross-check; the host time is used only past the 171.8 s wrap or without
  a valid S5.
- **Consistency verdict** (O1, O2 of THEORETICAL-FOUNDATION §7.1), and plan Task 9 steps 4-5.
- **Board-silence limit (physicist, pre-existing):** the board counts as silent only after
  max(90 s, 1.5 × the ST interval), so with `ST 3 5` a stall of up to about 7 minutes is stored
  as zero-count minutes (ADR-006: missing is not zero). Proposed: a limit from the trigger rate,
  max(5 s, 13.8 / R) with 13.8 = -ln(10^-6), and a check of each ST report's S4 against the
  minutes it covers.
- **24 h validation** at LEOPARD on a lab PC, with one USB replug and one restart.
- **≥ 60 min capture** with `ST` reports (CA0).
- Whole-branch checks and reviews (plan Task 12 steps 2-3).
- **Cloud sync** and the public page: the next spec.

## Next

Close the contributor's HV calibration and record its plots. Then Task 12 steps 2-3 (full checks and
reviews), the 60-minute capture, and the 24 h run. Ask the contributor which clock to use for point
intervals.
