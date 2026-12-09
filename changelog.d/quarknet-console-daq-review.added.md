- QuarkNet exports: scaler intervals by the board's own clock (`board_seconds`), the signed
  difference between the hardware coincidence counter and the events received, each event's time by
  the board's clock (`board_s`), and in `sessions.json` the configured `site` and notes on what is
  not corrected. The board's sensors are labelled as such (`board_pressure_mbar`,
  `board_temperature_c`).
- `disk.watch` names the drives whose free space also counts, for a WSL distribution that is not on
  `C:`.
- `quarknet export` writes `hours.csv`: coincidence and singles rates per UTC hour from the board's
  hardware counters and its own clock, independent of the computer's clock.
