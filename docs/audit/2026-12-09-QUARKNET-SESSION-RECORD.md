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

5. **Security review of the console acquisition** (resumed session, after the computer shut down
   overnight): one medium and one low finding, both applied. A `disk.watch` drive that cannot be
   read no longer switches off the free-space guard (it raises `disk-watch-unreadable`), and
   exports are owner-only and refuse a link or another user's directory. Nothing in the delta
   reaches the network; SQL is parameterised; no board text reaches a CSV. *security-reviewer.*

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
- **What board-timed minutes would change**, on the same 1717 events: placing each event in its
  minute by the board's counter (anchored at the median offset) instead of the computer's receive
  time moves 6 events (0.35 %) across the 3 minute boundaries, about 2 per boundary in a minute of
  about 600, against a Poisson error of about 4 %. The computer's clock ran 0.08 % slower than the
  board's over the 175 s (a linear fit through ±0.23 s jitter; too short to call a drift).
  **[verified]** (stored data) Board-timed minutes are therefore not worth the change before the
  24-hour run shows otherwise. *Adjutant's call.*
- **A killed recording and a restart** (virtual board, built CLI, 2026-12-09): a second `record`
  on the same store is refused while the first runs; after `kill -9` the next `record` closes the
  open session ("agent restarted: the previous run did not close this session") and starts a new
  one, with no duplicate minute. The minute that ended 6 s before the kill had not been stored yet
  (minutes are decided every 5 s, 2 s after their end, once a later coincidence arrives); its
  triggers and raw lines were. **[verified by running]**
- **Memory after the fix:** a 110-minute `record` against the virtual board (47 events/s, the
  built CLI) went from 99 MB to 116 MB in 100 min and 127 MB at 105 min, in steps rather than a
  steady climb; before the fix it grew about 90 MB every 10 min. CPU 7 to 10 % of one core; the
  store grew 4.5 MB a minute. **[verified by running]** (the 5-hour run started overnight was lost
  when the computer shut down; whether memory levels off over a day is for the 24-hour run.)
- **Exports agree with themselves** (that run, 109 minutes): no gap or duplicate in
  `minutes.csv`; `s4_minus_received` 0 in all 108 counted intervals; `hours.csv` recomputed from
  `scalers.csv` exactly; the rate from minutes (2859.4 per minute) and from the board's counters
  (2859.0) differ by 0.01 %. **[verified by running]** (virtual board)
- The 2026-12-08 note that the WSL monotonic clock ran 1.5 % fast is far beyond normal clock
  slewing. **Re-measured** on the same computer for one hour (2026-12-09, 16:46 to 17:46 UTC): the
  monotonic and wall clocks ran within 0.045 % of the raw monotonic clock over the first 5 min and
  within 0.002 % over the hour (end: -0.001 %). **[verified by running]** The 1.5 % was not
  reproduced; it may have followed a resume of Windows from sleep. The board's 25 MHz counter
  remains the reference for interval lengths.

## Open items

- **First run of `record` on the real board**, then 60 min, then 24 h with a replug and a restart.
- **On that first run:** is the mean of `s4_minus_received` about 0 (boundary jitter) or about +1
  per interval (a systematic loss of 0.1 to 0.2 %)? Both 2026-11-23 intervals gave +1.
- Minutes and scaler intervals are compared on the host timeline; with a GPS fix and a host clock
  off by more than 2 s they would be shifted (code review). Not reachable at LEOPARD (no GPS fix).
- Minute assignment still uses the computer's clock without GPS; the board's counter could time
  every event (as `board_s` does in exports). On the stored data it would move 0.35 % of events
  (above): revisit only if the 24-hour run shows a larger effect.
- HV calibration of both channels, and the pressure reference, as on 2026-12-08.
- At the end of that run the end-of-session queries timed out (`no reply to "DG" within 3000 ms`),
  which a 4-minute run did not show. Only the closing status is affected; to look into.
- **Proposal (needs the contributor's yes and an FR3 amendment):** a `quarknet check` command that
  runs on a stored run the checks done by hand on 2026-12-09: gaps and duplicates of minutes, the
  distribution of `s4_minus_received`, hours recomputed from the board's counters, and the rate
  from minutes against the rate from the counters. It would answer the first-run question above
  directly and give the 60-minute and 24-hour validation runs a pass or fail.
