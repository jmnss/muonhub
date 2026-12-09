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

- **Ctrl-C** (or closing the terminal) ends the session cleanly. If the program crashes, the data
  already stored stays; a power cut or a crash of the computer loses about the last ten seconds.
- **`NOT RECORDING`** is printed every minute while no minute can be stored, with the reason: the
  cable is unplugged (it reconnects by itself, as a new session), the coincidences stopped while the
  board still answers (high voltage, cables), or the store failed. The missing minutes are absent
  from the data. They are never stored as zero.
- When it ends, `record` exits with code **3** if it ended while not recording, or recorded no
  complete minute in more than 5 minutes; a script can stop there instead of exporting nothing.
- Only one command can use the board at a time: stop the recording before you calibrate.

For a run of days, use a terminal that survives you closing the window:

```bash
tmux new -s quarknet        # then: scripts/quarknet record
                            # Ctrl-B, D leaves it running; tmux attach -t quarknet returns
```

Keep the computer from sleeping, and watch the disk: plan for about **1.6 kB per coincidence**
(1.4 GB per day at 600 per minute, 2.3 GB per day at 1000). Recording stops cleanly when the disk is
nearly full. On WSL the space that counts is that of the Windows drive `C:`; if your distribution
lives on another drive, set `"disk": { "watch": ["/mnt/d"] }` in the configuration. If a drive
listed there cannot be read, `record` prints a `WARNING` every minute: that drive is then not
guarded, though the disk holding the data still is.

## 3. See what was recorded

```bash
scripts/quarknet sessions
```

A **session** is a stretch of data with one fixed configuration. This works while recording.
Calibration sessions and science sessions shorter than 5 minutes without a complete minute are
hidden (`--all` shows them). A longer science session without a single complete minute is always
shown, with a warning: something went wrong during it.

## 4. Export to files

```bash
scripts/quarknet export                                        # every science session
scripts/quarknet export --session f5a4cddf                     # one session (the start of its id)
scripts/quarknet export --since 2026-12-08 --until 2026-12-15  # sessions touching those UTC days (both included)
scripts/quarknet export --triggers --raw --out my-data         # also every event, and the board's text
```

Exporting never changes or deletes the stored data, and never overwrites a folder with files in it.
The exported folder and files are readable only by you, since `sessions.json` holds the site's
position: to share them, copy them or change their permissions (`chmod -R go+rX my-data`).
Short sessions from trying things out are science sessions too: choose yours with `--session`.

| File | One row per | Columns to know |
|---|---|---|
| `minutes.csv` | complete minute | `coincidences`: counts in one UTC minute, uncertainty √N; with `timing` `partial` (no GPS fix) it is a minute of the computer's clock. `board_pressure_mbar` and `board_temperature_c` are the board's own sensors (see section 5) |
| `scalers.csv` | status report of the board (about a minute) | the board's own hardware counters: singles `ch0`..`ch3` and `coincidences`. `board_seconds`: the length by the board's clock, exact to the second; `seconds`: by the computer's clock (under WSL up to about 1 s off each). Use only rows where `interval_counts` is `yes`, and `board_seconds` for rates |
| `hours.csv` | UTC hour | the hardware counters over the board's own seconds: `coincidences_per_min` ± `error_per_min` and the singles per minute, from the status intervals centred in the hour. `coverage` is the fraction of the hour used; intervals with lost events are left out and counted. **The rates to start an analysis with** |
| `sessions.json` | session | thresholds, coincidence, gate, start and end; every calibration with its scan points; the `site` and `notes` on what is not corrected |
| `triggers.csv` (`--triggers`) | coincidence event | edge times and time over threshold per channel, in ns; `board_counter` and `board_s`, the time by the board's own 25 MHz clock since the session's first event |
| `raw-<session>.txt` (`--raw`) | line of the board | exactly what the board sent, for QuarkNet's e-Lab |

`minutes.csv` (events received) and `scalers.csv` (counted in hardware) measure the same thing in two
ways. The column `daq_check` compares them: `ok` (they agree within 5 events or 0.2 %, so a low rate
is what the detector saw), `lost` (they disagree: an acquisition fault, leave it out) or `unknown`
(not comparable). `s4_minus_received` gives the difference itself: over many rows its mean should be
about 0.

**A minute is never rejected for having few counts.** It is left out of `minutes.csv` only when:

- the coincidences stopped for longer than a real decrease could explain: 30 times the mean time
  between them, and at least 5 s (at this detector's rates the 5 s decides);
- the board was disconnected or silent during it;
- it is the first or last, incomplete, minute of a session.

The events themselves are always kept.

**Where and how.** Add a `site` block to the `quarknet` section of the configuration, and every
export carries it:

```json
"site": { "name": "LEOPARD", "altitudeM": 2320, "axisZenithDeg": 0, "separationCm": 50 }
```

Every field is optional; give the ones you have measured: also `latitudeDeg`, `longitudeDeg`,
`axisAzimuthDeg`, `paddleAreaCm2`, `absorber` and `notes`. (2320 m is the altitude the lab's RE626
station declares; the separation here is only an example.)

## 5. Before you use the rates for physics

- **Set the voltage on the plateau of both counters** and do not touch it during the run. Off the
  plateau, a small voltage drift changes the rate and looks like a physical effect.
- **Pressure.** The rate falls when the pressure rises. At LEOPARD the board's barometer reads about
  985 mbar where 750 to 770 hPa is expected, so its absolute value is wrong. Its changes may serve
  a local barometric fit only after comparing it with a reference barometer over several days shows
  a slope of 1 within a few percent and no dependence on the board's temperature; otherwise record
  the pressure with another instrument. A fit needs weeks covering a range of at least about 10 hPa:
  at Quito the pressure moves a few hPa a day. (The lab's Raspberry Shake, RE626, has no pressure
  sensor: one geophone and three accelerometers.)
- **Clock.** Without a GPS fix the minutes use the computer's clock. Under WSL that clock can be off
  by up to about a second at a time, though right on average. One second in a 60 s minute is 1.7 %
  of that minute's rate, about half its Poisson error; over an hour it falls below 0.03 %. Without
  GPS, analyse hourly sums or longer, and take interval lengths from `board_seconds`.
- **Dead time** is not corrected (the CRMD 6000 does not document it); if it is 10 µs or less, it
  changes the rate by at most 0.015 % at 15 events/s.
- The rate of two stacked paddles is a **coincidence rate** for that geometry. Write down the areas,
  the separation, the orientation and the place.
