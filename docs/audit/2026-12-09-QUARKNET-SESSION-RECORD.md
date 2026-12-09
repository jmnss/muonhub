# Session record — 2026-12-09 · QuarkNet console acquisition: reviews and a long run (fork)

The Adjutant worked alone overnight, at the LEOPARD contributor's request ("seguir desarrollando el
proyecto tan lejos como puedas", with everything pre-approved), while the board was out of reach.
Continues [`2026-12-08-QUARKNET-SESSION-RECORD.md`](2026-12-08-QUARKNET-SESSION-RECORD.md).

## What was decided

1. **Independent review of the 2026-12-08 work** by the code, silent-failure and physicist reviewer
   agents, read-only. Every finding was fixed in this session or is listed below. No veto.
   *Adjutant's call, under the contributor's standing approval.*
2. **The hardware-counter tolerance is max(5 events, 0.2 %)**, not 1 %: dead time removes events
   from S4 and the stream alike, so it cannot explain a difference, and 1 % would hide losses as
   large as a pressure effect. *Physicist review.*
3. **Scaler rates use the board's own clock** when two consecutive status lines give it (clock word
   and 1PPS count must agree); otherwise the computer's. *Adjutant's call.*
4. **Exports label the board's barometer and thermometer as the board's** (`board_pressure_mbar`,
   `board_temperature_c`) and carry the event time by the board's counter and the configured site.
   *Physicist review.*

## Facts established

- **Memory leak in the device read loop** (`sources/supervisor.ts`, present since the first agent
  commit): every chunk raced against one long-lived promise, which kept a reaction, and so the
  chunk, for the whole connection. About 90 MB per 10 min at the virtual board's 47 events/s;
  200 000 chunks kept 137 MB, about 685 bytes each. At the real board's 10 to 17 events a second,
  each of 3 to 5 lines read in a few chunks, that is of the order of 1 GB a day (an estimate, not
  measured). Fixed and covered by a test. **[verified by running]**
- **Scaler intervals by the board's clock** on the stored LEOPARD data of 2026-11-23: 60 intervals
  of 60 s and 12 of 61 s; 72 intervals summed 4332 s by the board and 4333 s by the computer.
  **[verified]** (stored data)
- **The virtual board could start a trigger inside the previous one** (two coincidences within a
  few 40 ns ticks), which a real board merges. The agent took it for a counter discontinuity and
  ended the session. Fixed in the simulator. **[verified by running]**
- **A busy computer raised "no coincidences" falsely**: lines still queued were taken for silence.
  The quiet time is now measured to the last line heard. **[verified by running]** (virtual board,
  computer at a load of about 12 on 8 cores)
- **Board clock against the computer's** on the 1717 stored events of session `f5a4cddf`
  (2026-11-23): over 175 s the computer's receive times wander between 0.55 s behind and 0.36 s
  ahead of the board's 25 MHz counter (`board_s` in the export). **[verified]** (stored data)
- The 2026-12-08 note that the WSL monotonic clock ran 1.5 % fast is far beyond normal clock
  slewing: **to be re-measured** against the board's 25 MHz counter.

## Open items

- **First run of `record` on the real board**, then 60 min, then 24 h with a replug and a restart.
- **On that first run:** is the mean of `s4_minus_received` about 0 (boundary jitter) or about +1
  per interval (a systematic loss of 0.1 to 0.2 %)? Both 2026-11-23 intervals gave +1.
- Minutes and scaler intervals are compared on the host timeline; with a GPS fix and a host clock
  off by more than 2 s they would be shifted (code review). Not reachable at LEOPARD (no GPS fix).
- Minute assignment still uses the computer's clock without GPS; the board's counter could time
  every event (as `board_s` does in exports) and make minutes immune to a slow computer.
- HV calibration of both channels, and the pressure reference, as on 2026-12-08.
