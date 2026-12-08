# Session record — 2026-12-08 · QuarkNet data taking from the console (fork)

Participants: the LEOPARD contributor (fork owner) and the Adjutant. Continues
[`2026-11-23-QUARKNET-SESSION-RECORD.md`](2026-11-23-QUARKNET-SESSION-RECORD.md).

## What was decided

1. **Priority: calibration and local data taking from the console**, for a geomagnetic cutoff
   rigidity project. The web part comes later. *Contributor.*
2. **The QuarkNet store syncs every 10 s** (`synchronous = NORMAL` + periodic checkpoint) instead of
   at every commit: see the throughput fact below. Loss in a power cut is about 10 s; none when the
   process dies. *Adjutant's call.*

## Facts established

- **Event stream against hardware counter** on the real data of 2026-11-23: 543 and 594 triggers
  stored, S4 = 544 and 595. **[verified]** (stored data)
- **After `RB` the board sends no event lines until the next `CE`.** 88 minutes of the two
  calibration sessions of 2026-11-23 were stored as 0 coincidences while S4 counted about 600 to
  1000 per minute. The rows remain in that database (nothing is rewritten); lists and exports leave
  out every calibration minute. **[verified]** (stored data)
- **Throughput before the fix:** about 39 triggers per second under WSL (one disk sync per line and
  per trigger); the real rate is 10 to 17. After: 10 900 triggers per minute kept up with at 12 % of
  a CPU, the most that was tried. **[verified by running]** (virtual board)
- **Storage:** 1.6 kB per trigger. **[verified by running]** On the contributor's PC, `C:` had 22 GB
  free while WSL reported 921 GB. **[verified]**
- **WSL clock:** the monotonic clock ran about 1.5 % fast against the raw one; the wall clock is
  stepped back to true time (it matched the board's clock within 1 s over 89 min). **[verified]**
- **HV of Ch1:** the 22 stored points (0.70 to 1.10 V, reference Ch0) give no plateau under the
  present rule; 0.90 to 1.10 V scatters between 918 and 1017 per minute (± 22). Version 2 (0.9 V) is
  a manual choice. **Ch0 has not been scanned.** **[verified]** (stored data)

## Open items

- **First run of `record` on the real board**, then 60 min, then 24 h with a replug and a restart.
- **HV:** Ch1 again over 0.9 to 1.2 V with longer points, and Ch0 over the full range.
- **Board-silence limit** (from 2026-11-23, still proposed): a stall below 90 s is still counted as
  live time, so a minute can be stored short. Comparing `scalers.csv` with `minutes.csv` shows it.
- **Independent pressure** for the barometric correction: the board's barometer is not usable.
- Independent review of this session's changes (code, silent failures).
- The branch exists only on the contributor's PC: `origin` is the maintainer's repository.
