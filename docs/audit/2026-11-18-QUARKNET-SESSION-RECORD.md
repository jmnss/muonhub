# Session record — 2026-11-18 · QuarkNet CRMD 6000 integration (fork)

Participants: the LEOPARD contributor (fork owner) and the Adjutant. Work happens in the
contributor's fork. The maintainer approves it as a whole when it is presented.

## What was decided

1. **Direction.** MuonHub does not replace QuarkNet's e-Lab. It focuses on live visibility
   worldwide, open data, comparison, and download, with no heavy cloud analysis. Downloads keep
   the raw DAQ format so e-Lab analyses stay possible.
2. **First target.** The LEOPARD QuarkNet board (6000 series), local on the agent, with a
   **calibration assistant**. Other institutions come after it is proven viable.
3. **Public page (later spec).** Coincidence rate, summary, environment (pressure, temperature),
   GPS location, and institution.
4. **Base branch.** `feat/quarknet-daq` on `feat/m2-web-platform` (contains the M1 agent).
5. **Antigravity's earlier commit** (`4c6720f`, unpublished) was reviewed and dropped. The `WC`
   formula was kept in the spec. The hardcoded clock, the security-rules change without negative
   tests, ToT stored as amplitude, and the invented geometry were rejected.
6. **Approval in the fork.** The contributor approves specs and plans. Spec 0093 is approved
   (2026-11-18), including the command console (FR4b) the contributor requested.
7. **Hardware.** Board on the contributor's Windows PC via `usbipd-win` for development and
   capture; 24 h validation later on a lab Linux PC or Raspberry Pi.
8. **Execution.** Subagent-driven: Sonnet implements; Opus reviews only at critical points. See the
   plan's "How it is executed".

## Facts established

- LEOPARD setup: two stacked paddles on Ch0 and Ch1, 2-fold (`WC 00 13`). **[confirmed by the
  contributor with the maintainer]**
- The manual (6000-series CRMD, DAQ v2.5, 2010 v1.1) is self-inconsistent on the CPLD clock
  (25 MHz/40 ns vs "10 ns units"; TMC 1.25 ns vs 0.75 ns "pre-6000"). The decoder measures the
  clock from 1PPS; the FR0 capture confirms the nominal value. **[verified by reading the manual]**
- On the 6000 series, PMT high voltage is set by hand (potentiometer + multimeter). The DAQ sets
  thresholds (`TL`) and coincidence (`WC`), and reads scalers (`DS`/`ST`). **[verified]**

## Artifacts

- Spec: `specs/0093-quarknet-crmd-daq/spec.md`
- Plan: `docs/product/plans/0093-quarknet-crmd-daq.md`

## Next

Task 0 steps 1–2 done (Node 24.22.3, pnpm 11.28.4, dependencies installed). Step 3 (baseline checks) was stopped by the system for low memory and is still pending. Contributor says "ejecuta el plan" → rerun Task 0 step 3 (one command at a time if memory is tight), then Task 1.
