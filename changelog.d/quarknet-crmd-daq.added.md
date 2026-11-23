- QuarkNet CRMD 6000 on the agent: with `deviceType: "quarknet-6000"` the daemon runs a QuarkNet agent
  that configures the board (`CD`, queries, thresholds, coincidence, gate, `ST 3 n`, read-back, `CE`),
  keeps every line in both directions in the raw layer, and stores triggers, scaler intervals and
  complete minutes locally. A new session starts on every reconnect, board reset or configuration
  change; a failed start is shown in the status and the event log and never enables counting.
- QuarkNet CRMD 6000 calibration and console: `muonhub-agent quarknet console|scalers|calibrate
  threshold|calibrate hv|calibrations|status` and QuarkNet pages in the local panel. They run a
  threshold scan and a guided high-voltage plateau (coincidence rate and singles rate with
  ±sqrt(N)/T, expected accidental coincidences next to the measured rate), suggest an operating
  point or the threshold noise kink, and store a versioned local calibration. Board control uses an
  owner-only socket, and a point disturbed by a reset or another command is discarded, never
  plotted.
- Virtual QuarkNet board in `@muonhub/simulator`, `accidentalRate` in `@muonhub/physics`, a
  byte-exact raw export for e-Lab, and the LEOPARD board's observed serial formats in
  `docs/science/SERIAL-FORMATS.md` §6. The expected-rate verdict is not available yet.
- User manual page "Calibrating a QuarkNet detector".
