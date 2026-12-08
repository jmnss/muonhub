# Calibrating a QuarkNet detector

> For the QuarkNet Cosmic Ray Muon Detector (CRMD), **6000 series**, connected to the MuonHub
> agent. Written in plain English on purpose, so it is easy to follow in a second language.
> Technical details: [`../operations/AGENT.md`](../operations/AGENT.md) (configuration, sockets) and
> [`../science/SERIAL-FORMATS.md`](../science/SERIAL-FORMATS.md) §6 (what the board prints).

---

## 1. What calibration is, and why

A QuarkNet detector has up to four **counters** (a scintillator paddle with a photomultiplier tube,
PMT). A pulse from a counter is only counted if it is **big enough**. Two settings decide this:

- the **threshold** (in millivolts, mV): the smallest pulse the board accepts. Set on the board by
  the agent, with the command `TL`.
- the **high voltage** (HV) of the PMT: how much the tube amplifies. On the 6000 series you set it
  **by hand**, with a potentiometer on the power distribution box, and you read it with a
  multimeter. The board and the agent **cannot** set it (QuarkNet manual, chapter 6).

If the threshold is too low you count electronic noise. If the HV is too low you lose real pulses.
Calibration finds good values: a threshold above the noise, and a voltage on the **plateau**, where
the count stops changing much when you change the voltage (manual, chapters 2 and 6).

Calibration changes only **future** settings. It never changes data already recorded.

## 2. What you need

- The QuarkNet board connected by USB to the computer that runs the MuonHub agent.
- A **multimeter**.
- The **power distribution box** with one potentiometer per counter.
- The agent configured for the device (see `AGENT.md`, section "QuarkNet CRMD 6000").
- About one to two hours for a full HV plateau of two counters.

## 3. Words used here

- **Singles rate**: how many pulses one counter sees per minute.
- **Coincidence rate**: how many times the counters you chose (for LEOPARD, Ch0 and Ch1 together)
  fired inside the board's time window, per minute.
- **Accidental coincidences**: two unrelated pulses that happen to fall in the same window. They
  grow with the singles rates. The tools print the expected number so you can compare.

A coincidence of two paddles is a much cleaner signal than one paddle. Even so, the tools talk
about **rates**; they never call a single event a muon.

## 4. The order of the work

1. Thresholds to the manual's default, **300 mV**.
2. **HV plateau** for each counter, with the two-counter method.
3. Optional: a **threshold scan** (looking for the noise "kink").
4. Save the result, and set the potentiometers to the chosen voltages.

### Step 1. Thresholds at 300 mV

This is the starting point of the manual. In the agent's console:

```bash
node apps/agent/dist/cli.js quarknet console --send "TL 4 300"
```

(`4` means all channels.) If the agent is installed as a service, the same with the installed
command, as the service user (board control needs the owner-only socket):

```bash
sudo -u <service user> muonhub-agent quarknet console --send "TL 4 300"
```

A setting like this starts a **new session**: the agent prints `(new session: ...)`. That is normal.
Every session has exactly one known configuration.

### Step 2. HV plateau, one counter at a time (two-counter method)

You need **two** counters because the plateau is seen in the **coincidences** between them.

- The **reference counter** stays fixed at a good voltage, **0.7 to 0.9 V**.
- The **tested counter** goes through voltages from **0.5 V to 1.5 V in steps of 0.1 V**.
- Measure **2 minutes** at each voltage (a longer time gives smaller error bars).
- When the coincidences stop rising and level off, you are on the **plateau**. Choose a voltage
  **not far after the plateau begins**: you are safe from the steep part, and the tube is not
  pushed harder than needed.

Do this for Ch0 (with Ch1 as reference), then for Ch1 (with Ch0 as reference).

On the command line:

```bash
node apps/agent/dist/cli.js quarknet calibrate hv --channel 0 --reference 1 --seconds 120
# installed form:
sudo -u <service user> muonhub-agent quarknet calibrate hv --channel 0 --reference 1 --seconds 120
```

The tool asks you to set the potentiometer and **type the voltage the multimeter shows**. Accepted
forms: `0.85`, `0,85`, `850 mV`. It then measures for the time you gave and shows the point.
At the prompt:

- type a voltage to measure the next point;
- `u` removes the last point (undo);
- `d` finishes.

When you finish, the tool suggests an operating voltage and says why, in one sentence. You can
accept it, type your own voltage (the origin is then recorded as `manual`), or discard. It saves a
versioned **calibration**.

**In the panel** (page `/quarknet/calibrate/hv`, see section 6) the same steps are a form with live
plots. The page can first set all thresholds to 300 mV (checked by default).

How the suggestion is chosen. A **plateau** is a run of at least three points whose coincidence
rate agrees with the running mean (within 2 sigma, and at least a 2 % margin) and that is shown
to be flat:

- it spans at least **0.2 V** (three of the manual's 0.1 V steps);
- its fitted straight-line slope, including its 2 sigma uncertainty, is below **5 % per 0.1 V**;
- no point measured above it is higher by more than 3 sigma and 5 %.

The suggestion is about **one step (0.1 V) above the start** of the plateau, as the manual
advises ("not far after the plateau begins"; drift matters least near its centre). The
suggestion says where singles start to rise much faster than coincidences (possible noise); stay
below that. If there is no plateau, you get **no suggestion**. That is an answer, not an error:
take more points, at higher voltages if the coincidences are still rising.

**Measure the whole range the manual asks for (0.5 to 1.5 V in 0.1 V steps), not only around the
expected value.** On the lab board on 2026-11-23, a scan of channel 1 from 0.70 to 0.88 V rose
by about 48 % (21 % per 0.1 V) with no bend: there was no plateau within 0.70-0.88 V.
Accidentals (under 1 per minute) cannot explain the rise; most likely channel 1's efficiency was
still increasing.

Checks that make a plateau scan trustworthy:

1. **Measure the first voltage again at the end.** The scan runs upward in time, so a drift with
   time looks like a voltage effect.
2. **One point with the paddles moved apart sideways** measures the correlated background that is
   not from muons crossing both paddles.
3. **Singles with the room lights on and off** show a light leak.
4. Optional: **a run with a delay cable** on one channel measures the accidentals and the
   coincidence window.

### Step 3 (optional). Threshold scan

A low threshold lets in noise. If you plot the singles rate against the threshold, the rate falls
quickly while noise is removed, then flattens: that bend is the **noise kink** (manual, chapter 2,
Figure 12). You operate **slightly above** the kink.

```bash
node apps/agent/dist/cli.js quarknet calibrate threshold --channel 0 --from 300 --to 1000 --step 100 --seconds 10
```

Do this **after** the HV plateau, because the kink depends on the voltage. Ctrl-C stops the scan and
restores the previous configuration. The tool may say that **no clear kink was found**: then keep
300 mV, or repeat the scan after the HV is set. At LEOPARD the first scan of Ch0 (300 to 1000 mV)
gave flat coincidences and no kink.

### Step 4. Save, and set the potentiometers

1. Set each potentiometer to the chosen voltage, checking with the multimeter.
2. Apply the saved calibration to the board (this starts a new session):

   ```bash
   node apps/agent/dist/cli.js quarknet calibrations
   node apps/agent/dist/cli.js quarknet calibrations --apply 1
   ```

   The HV values are only **reminders**: the tool cannot set them for you. A calibration that holds
   only an HV value has nothing to apply: set the potentiometer and you are done.
3. To keep the settings in the board's own memory (`SA 1`), use the **Save to board** button in the
   panel. It is a separate, confirmed action. No calibration step sends it by itself.

Then take data: [`RECORDING-WITH-A-QUARKNET-DETECTOR.md`](RECORDING-WITH-A-QUARKNET-DETECTOR.md).
It also explains the shorter form `scripts/quarknet <command>`, which replaces
`node apps/agent/dist/cli.js quarknet <command>` everywhere on this page.

## 5. How to read the output

A one-point measurement:

```bash
node apps/agent/dist/cli.js quarknet scalers --seconds 60
```

The table has one row per counter: `Ch0`, `Ch1`, `Ch2`, `Ch3` (singles) and the coincidence
counter. Columns:

- **hex** and **counts**: the board prints counts in hexadecimal. The tool shows both, so you can
  check them against your own notes (`0000050D` is 1293).
- **rate per minute ± sqrt(N)/T**: the counts divided by the time, with its statistical
  uncertainty. With N counts in T minutes the uncertainty is sqrt(N)/T. For example, 416 counts in
  about one minute is 424 ± 21 per minute. Do not compare two points closer than their uncertainty.
- **Expected accidental coincidences**: the rate of chance coincidences, calculated from the
  singles rates and the board's window. It is shown **next to** the measured coincidence rate. It
  is **never subtracted** from the data.
- **Interval**: the time of the measurement. The rates use the **board's own clock** (its 25 MHz
  counter), and the computer clock is shown next to it as a cross-check. A point longer than
  171.8 s, or one where the board's counter is not available, falls back to the computer clock with
  a warning.
- **Warning** lines: read them. They say, for example, that the time and the board's counter
  disagree.

### What "discarded point" means

A point is **discarded** (shown as discarded, and never plotted) when something happened during it
that makes its counts unreliable: the board was reset, the USB cable was lost, you or another
program sent a command that changes the settings, the session changed, or you stopped the run. A
discarded point is better than a wrong point. A threshold scan **stops** at the first discarded
point, because after a reset the thresholds are no longer the ones the scan set. Measure that
point again.

## 6. The panel pages

If the agent has its local panel enabled (see `AGENT.md`), the **QuarkNet** section has:

| Page | Use |
|---|---|
| `/quarknet` | status: session, configuration, clock, GPS, last rates, last calibration |
| `/quarknet/scalers` | one measurement, as in `quarknet scalers` |
| `/quarknet/calibrate/threshold` | threshold scan with a live plot and error bars |
| `/quarknet/calibrate/hv` | the HV plateau: type the multimeter voltage, measure, see the plot and the suggestion |
| `/quarknet/calibrations` | stored calibrations; compare two; apply one |
| `/quarknet/console` | free commands; only if the configuration has `"maintenanceMode": true` |

Every calibration page shows the **command log**: every command written to the board, so you can
learn what is happening.

## 7. Limitations (please read)

- **HV is set by hand** on the 6000 series. The tools only guide you and record what you typed.
- **The board's barometer at LEOPARD looks uncalibrated.** It reads about 985 mbar at an altitude of
  about 2.4 km, where roughly 750 to 770 hPa is expected. Do not use its pressure for corrections
  until it is checked.
- **GPS without lock means computer time.** With no GPS fix, events have no GPS-derived time and
  the agent uses the computer's clock. The minute records say so. Keep the computer clock
  synchronized (NTP).
- **There is no "consistent / not consistent with expectation" verdict yet.** The expected
  coincidence rate of two stacked paddles is a proposed model in
  [`THEORETICAL-FOUNDATION.md`](../science/THEORETICAL-FOUNDATION.md) §7.1. Two open items (O1, O2)
  must be closed and reviewed first. Until then you get measured rates and the plateau, not a
  verdict.
- Calibrations stay **local** for now. Cloud sync and the public page for QuarkNet data are a later
  specification.
