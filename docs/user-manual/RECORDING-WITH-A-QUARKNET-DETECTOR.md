# Recording with a QuarkNet detector

> For the QuarkNet CRMD **6000 series**. How to take data from a terminal, keep it on your own
> computer, and get it out as CSV files. No account and no internet connection are needed.
> First calibrate: [`CALIBRATING-A-QUARKNET-DETECTOR.md`](CALIBRATING-A-QUARKNET-DETECTOR.md).

All commands are run from the repository folder. `scripts/quarknet` finds the right Node version and
builds the agent the first time. After updating the code, rebuild with
`pnpm exec turbo run build --filter=@muonhub/agent...`.

## 1. Once: the configuration file

Save this as `~/.config/muonhub/agent.json` (replace `USER`; find the `path` with
`ls /dev/serial/by-id/`). Every command then uses it.

```json
{
  "deviceType": "quarknet-6000",
  "source": { "kind": "serial", "path": "/dev/serial/by-id/usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0" },
  "stateDir": "/home/USER/.local/state/muonhub",
  "runtimeDir": "/home/USER/.local/state/muonhub",
  "panel": { "enabled": false },
  "mirror": { "enabled": false },
  "quarknet": { "activeChannels": [0, 1], "fold": 2, "gateTicks": 10, "thresholdsMv": { "0": 300, "1": 300 } }
}
```

The `quarknet` block matters: the agent sends these values again after every reconnection, so a
power cut cannot silently change the thresholds or the coincidence in the middle of a run.

**On Windows with WSL**, connect the board to Linux first, in PowerShell:
`usbipd list`, then `usbipd attach --wsl --busid <id> --auto-attach`. Leave that window open:
`--auto-attach` reconnects the board if the cable moves.

## 2. Record

```bash
scripts/quarknet record                # until Ctrl-C
scripts/quarknet record --minutes 60   # for one hour
```

One line appears for each complete minute, in UTC:

```
2026-12-08T08:03Z  coincidences 440 ± 21.0  singles/min Ch0 2480 Ch1 601  986 mbar  24.0 C
```

- **Ctrl-C** (or closing the terminal) ends the session cleanly. If the computer crashes, the data
  already stored stays; a power cut loses about the last ten seconds.
- **If the cable is unplugged**, it says `NOT RECORDING` every minute and reconnects by itself, as a
  new session. The missing minutes are absent from the data. They are never stored as zero.
- Only one command can use the board at a time: stop the recording before you calibrate.

For a run of days, use a terminal that survives you closing the window:

```bash
tmux new -s muons           # then: scripts/quarknet record
                            # Ctrl-B, D leaves it running; tmux attach -t muons returns
```

Keep the computer from sleeping, and watch the disk: plan for about **1.6 kB per coincidence**
(1.4 GB per day at 600 per minute, 2.3 GB per day at 1000). Recording stops cleanly when the disk is
nearly full. On WSL the space that counts is that of the Windows drive `C:`.

## 3. See what was recorded

```bash
scripts/quarknet sessions
```

A **session** is a stretch of data with one fixed configuration. This works while recording.

## 4. Export to files

```bash
scripts/quarknet export                                        # every science session
scripts/quarknet export --session f5a4cddf                     # one session (the start of its id)
scripts/quarknet export --since 2026-12-08 --until 2026-12-15  # sessions touching those UTC dates
scripts/quarknet export --triggers --raw --out my-data         # also every event, and the board's text
```

Exporting never changes or deletes the stored data, and never overwrites a folder with files in it.
Short sessions from trying things out are science sessions too: choose yours with `--session`.

| File | One row per | Columns to know |
|---|---|---|
| `minutes.csv` | complete minute | `coincidences`: counts in 60 s, uncertainty √N. `timing` is `partial` when the GPS had no fix and the computer's clock was used |
| `scalers.csv` | status report of the board (about a minute) | the board's own hardware counters: singles `ch0`..`ch3` and `coincidences`, with the true `seconds`. Use only rows where `interval_counts` is `yes` |
| `sessions.json` | session | thresholds, coincidence, gate, start and end; and every calibration with its scan points |
| `triggers.csv` (`--triggers`) | coincidence event | edge times and time over threshold per channel, in ns |
| `raw-<session>.txt` (`--raw`) | line of the board | exactly what the board sent, for QuarkNet's e-Lab |

`minutes.csv` (events received) and `scalers.csv` (counted in hardware) measure the same thing in two
ways. The column `daq_check` compares them: `ok` (they agree, so a low rate is what the detector
saw), `lost` (they disagree: an acquisition fault, leave it out) or `unknown` (not comparable).

**A minute is never rejected for having few counts.** It is left out of `minutes.csv` only when the
coincidences stopped for longer than a real decrease could explain: 30 times the mean time between
them, and at least 5 s. The events themselves are always kept.

## 5. Before you use the rates for physics

- **Set the voltage on the plateau of both counters** and do not touch it during the run. Off the
  plateau, a small voltage drift changes the rate and looks like a physical effect.
- **Pressure.** The rate falls when the pressure rises. At LEOPARD the board's barometer reads about
  985 mbar where 750 to 770 hPa is expected. Do not use it for a correction: record the pressure
  with another instrument. (The lab's Raspberry Shake, RE626, has no pressure sensor: one geophone
  and three accelerometers.)
- **Clock.** Without a GPS fix the minutes use the computer's clock. Under WSL that clock can be off
  by up to about a second at a time, though right on average. Use a normal Linux computer for runs
  where single minutes matter.
- The rate of two stacked paddles is a **coincidence rate** for that geometry. Write down the areas,
  the separation, the orientation and the place.
