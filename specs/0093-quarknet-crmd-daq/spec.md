# 0093 — QuarkNet CRMD 6000 on the agent: acquisition, local storage, and calibration assistant

- **Status:** in-progress (approved 2026-11-18 by the LEOPARD contributor in the fork; pending the
  maintainer. Implemented 2026-11-23 except the FR4 consistency verdict, which waits for open items
  O1/O2 of the theoretical foundation §7.1, and the validation in practice at LEOPARD; console
  acquisition, DAQ checks and exports implemented 2026-12-08/09 against the virtual board, not yet
  run on the real board)
- **Milestone:** fork work by a LEOPARD lab contributor, proposed to the maintainer when it is
  validated; its milestone placement (likely M4 Open platform, or a dedicated device-integration
  milestone) is the maintainer's decision. Branch `feat/quarknet-daq`, built on
  `feat/m2-web-platform` (which contains the M1 agent).
- **Approval:** in this fork the LEOPARD contributor approves specs and plans. The maintainer
  reviews and approves the work as a whole when it is presented to him. Until then this spec is
  "approved in the fork, pending the maintainer".
- **Hardware access:** development and the FR0 capture use the board connected to the
  contributor's Windows PC, passed to WSL2 with `usbipd-win`. The 24-hour validation runs on a lab
  Linux PC or Raspberry Pi, where the board will live.
- **Owner:** written by the Adjutant with the LEOPARD contributor; implemented by the Adjutant;
  reviewed by `code-reviewer`, `silent-failure-hunter`, `physicist`, and `security-reviewer` (local
  panel routes).
- **Depends on:** spec 0083 (contracts v2), 0085 (physics), 0086 (simulator, `LineSource`), 0087
  (agent daemon); ADR-004, ADR-005, ADR-006, ADR-007, ADR-009.
- **Primary source:** *Classroom Cosmic Ray Muon Detector User's Manual*, 6000-series CRMD, DAQ
  v2.5 (QuarkNet, Jan 2010, v1.1) — kept by the contributor outside the repository. Cited below as
  "the manual".

## Context

**Why.** MuonHub wants to host detectors from other collaborations, starting with the **QuarkNet
Cosmic Ray Muon Detector (CRMD), 6000 series**, which the LEOPARD laboratory (USFQ) operates. The
goal is not to replace QuarkNet's e-Lab analyses: MuonHub's role is live visibility from anywhere,
open data, comparison with other detectors, and download. No heavy analysis in the cloud.

**First, one detector.** This spec covers the first step: the LEOPARD board working end to end
**on the agent, locally**: the agent talks to the DAQ, records everything, decodes it, and offers
a **calibration assistant**. That step proves the integration is viable before other universities
are invited.

**Why the calibration assistant comes first.** The QuarkNet plateau procedure is simple but
intimidating. You type DAQ commands (`TL`, `DS`, `ST`) in a terminal emulator, copy hexadecimal
scaler values into a spreadsheet, convert them to decimal, plot them, find the plateau by eye, and
then judge whether the measured rate is plausible for your paddle. The assistant automates
everything except the one step that physics makes manual: on the 6000 series, PMT high voltage is
set **by hand** with the potentiometer on each counter's base and read with a multimeter. The DAQ
cannot set it (manual, ch. 6).

**How this DAQ differs from CosmicWatch.** It is **command-driven and bidirectional**: 115200
baud, commands such as `CD`/`CE`/`TL`/`WC`/`DS`/`ST`/`DG`. Its event records are 16-word,
partly hexadecimal lines, and **one trigger can span several lines**. Timing comes from GPS (UTC
date/time, 1PPS) plus a CPLD counter with a sub-tick TMC. Scalers and environment (pressure,
temperature) arrive as command responses, not in event lines. The existing agent is read-only on
the serial port and parses one event per line, so this spec adds a write path and a dedicated
decoder.

**LEOPARD setup [confirmed by the contributor with the maintainer].** Two stacked scintillator
paddles on **Ch0 and Ch1**, 2-fold coincidence (`WC 00 13`). Board: 6000 series.

**What this is not.** Not the public live page or cloud sync of QuarkNet data (next spec). Not the
Bring Your Own Detector editor. No changes to Firebase security rules. No analysis beyond rates,
the plateau, and the consistency check.

## Functional requirements

### FR0 — Real capture before decoding (first task, gates the rest)

Record a real session from the LEOPARD board: power-up output, the responses to the manual's
start-of-run sequence (`H1, DG, DC, DS, DT, BA, TH, TI, V1, V2, ST 3 5, SA 1`; `H2`, listed in the
draft, is not a command on firmware 1.12 and was removed after the FR0 capture) and to
`TL`/`WC`/`CD`/`CE`, followed by at least one hour of event stream with `ST` reports. The capture
pins the facts this spec cannot assert yet:

- whether commands are echoed, and how a response ends (prompt, blank line, fixed line count);
- the exact text of `DS`, `ST`, `BA`, `TH`, `DG`, `TI`, `H1`, and `V1`/`V2` responses;
- the **nominal CPLD frequency**. The manual contradicts itself: "25 MHz… ticks every 40 ns", and
  elsewhere "units of 10 ns". It also gives TMC units of 1.25 ns, with 0.75 ns "pre-6000". The
  decoder measures the frequency (FR2) and does not hardcode it; the capture confirms the nominal
  value and the tick-to-TMC ratio;
- how multi-line triggers look in practice (manual Figure 33).

**Before the capture exists** *(Adjutant's call)*, T2–T6 may be built against provisional grammars
taken from the manual. Each provisional grammar is marked `unverified` in code and tests, and is
replaced by the captured grammar as soon as FR0 lands. The virtual board (FR5) starts from the
manual and is updated to the capture. Nothing is validated in practice on provisional grammars.

The capture is stored as test fixtures (`apps/agent` test data), unaltered, plus a short findings
note added to `docs/science/SERIAL-FORMATS.md` §6 (QuarkNet). The existing `capture` tool cannot
send commands; for FR0 it gains a minimal "send these commands, record everything" mode, which
reuses the FR1 write path.

### FR1 — Serial write path and command controller

- `AgentLineSource` gains an optional `write(text)` method; `SerialLineSource` implements it.
  Read-only sources (the existing CosmicWatch path) are unchanged. ADR-007 still holds: one process
  owns the port.
- A `QuarkNetController` sends commands one at a time (a queue, never interleaved), terminated by
  CR or CRLF per the capture. It matches each response by its observed shape, with a timeout. A
  timeout or an unrecognised response is an **error surfaced in status and the event log**, never
  a silent default.
- **Session start sequence** (configurable, defaults from the manual): `CD` → identification and
  status queries (`H1`, `DG`, `DS`, `DT`, `BA`, `TH`, `TI`, `V1`, `V2`) → `TL` for each
  active channel → `WC 00 <xy>` → gate width (`WC 02`/`WC 03`) → `ST 3 1` (status and scalers
  every minute, counters reset after each display) → `CE`. The same queries run at session end.
- **No `SA` by default** *(Adjutant's call)*. `SA 1` writes the configuration to the board's
  memory. The agent does not write board memory on its own. Instead, **every (re)connection
  re-sends the full configuration, reads it back (`DC`/`DT`/`TL` queries), and starts a new
  session**. A USB replug or a board power cycle therefore shows up as a session boundary, never as
  a silent change of settings. Saving to the board is an explicit "save to board" action in the
  calibration assistant.
- **Defaults before any calibration** *(Adjutant's call)*: the agent does not invent values. On
  first connection it reads the board's current thresholds, coincidence, and gate width, records
  them as the session configuration (origin `default`), and keeps them until a calibration is
  applied. The manual's factory threshold is −300 mV.
- `formatWcCommand(activeChannels, fold)`: the left hex digit is fold − 1, the right is the
  channel mask (manual: `WC 00 1F` = 2-fold, all channels; `WC 00 2D` = 3-fold with Ch0, Ch2, Ch3 — the manual's "without channel 2" counts from 1; mask bit n = channel n, confirmed by the LEOPARD board, whose `C0=17` reads back as "Ch(s) Enabled: 2,1,0";
  LEOPARD: `WC 00 13`). Gate width is in CPLD ticks, low byte in register 2 and high byte in
  register 3.
- **A configuration change (thresholds, coincidence, gate) ends the session and starts a new
  one** *(Adjutant's call)*. That way every session has one known configuration, recorded in its
  provenance.

### FR2 — Decoder (`apps/agent/src/parsing/quarknet/`)

- **Line classifier:** each raw line is an event record (16 words), a known command response, a
  command echo, or malformed. Malformed lines stay in the raw layer and are counted. They are
  never turned into events.
- **Event record words** (manual "Data Words"): 1 trigger CPLD count (hex, 32-bit); 2–9
  `RE0 FE0 RE1 FE1 RE2 FE2 RE3 FE3` (hex bytes: bits 0–4 TMC count, bit 5 valid edge, bit 7 of
  RE0 new trigger); 10 CPLD count at the latest 1PPS; 11 GPS UTC `HHMMSS.mmm`; 12 date `ddmmyy`;
  13 `A`/`V` validity; 14 satellites; 15 DAQ status flags (hex); 16 1PPS–GPS delay in ms (signed).
- **Assembly:** a new trigger begins on RE0 bit 7. Following lines without that bit belong to the
  same trigger. Edge time on a line = (line word 1 − trigger word 1, modulo 2³²) × tick +
  TMC × (tick / 32), where 32 is the number of TMC bins. This is checked against the capture
  before it is relied on. An edge counts only when its valid bit is set. Per channel: first rising
  edge, first falling edge after it, ToT = FE − RE (ns). Per event: multiplicity (channels with a
  valid rising edge), and Δt between channels.
- **Clock:** the CPLD frequency is measured from consecutive distinct 1PPS counts (modulo 2³²),
  as the manual recommends, and is kept as a running value with a sanity range around the nominal
  value from FR0. Events are timed only once a valid measurement exists. Before that, or when the
  1PPS jumps, the event keeps its raw words and host time but has no GPS-derived time.
- **Absolute event time** follows the manual's Appendix D: GPS second from word 11 + word 16/1000,
  rounded, plus (trigger − 1PPS count) / frequency. Events with trigger count `00000000` are still
  initialising (manual) and get no GPS time. `V` validity and status-flag bits are kept on the
  event and shown, never hidden.
- **Responses:** `DS` (scalers S0–S3 singles, S4 coincidences, hex), `ST` (pressure, temperature,
  scalers, GPS summary), `BA`, `TH`, `DG`, `TI`, and `H1`/`V1`/`V2` (identification and
  settings) are parsed into typed readings. Exact grammars come from FR0.
- **Integrity:** host receipt time is always recorded. A 32-bit rollover is handled, not treated
  as a reset. A trigger-count discontinuity or a scaler that goes backwards without the agent
  having sent `RB` or `ST 3` is logged as a warning.

### FR3 — Local storage

- **Raw layer (existing `raw_lines`, append-only):** every line in both directions, including the
  commands the agent sent, marked as outgoing *(Adjutant's call, so a session can be replayed and
  audited)*.
- **Decoded layer (new local tables):** one row per assembled trigger (raw words kept, decoded
  edges, ToT, multiplicity, GPS time if any, decoder version), and one row per scaler/status
  reading (per-channel singles, coincidence scaler, interval, pressure, temperature). These rows
  are derived deterministically from raw lines and can be rebuilt from them (ADR-006).
- **Per-minute records** *(Adjutant's call on the contract)*: an **agent-local** QuarkNet minute
  table with its own zod schema, not the shared `v2.MinuteRecordSchema`. That schema requires an
  amplitude and has no per-channel singles, and changing it is the next (cloud) spec's job. For
  each complete UTC minute (partial first and last minutes discarded, ADR-006 rule 7) it holds:
  - the coincidence-trigger count, bucketed by **GPS event time**;
  - the number of triggers in that minute that had **no GPS time**, bucketed by host time. A
    minute with any such trigger is flagged `timing: partial`, never silently merged;
  - mean pressure and temperature from the readings inside the minute (time-averages, never
    sums).

  Absent quantities stay absent, never 0.
- **Scaler intervals are kept as their own records** *(Adjutant's call)*. `ST`/`DS` scalers cover
  the DAQ's own intervals, which are not aligned to UTC minutes. They are stored as interval
  records (start, end, per-channel singles S0–S3, coincidences S4) and are never interpolated
  into UTC minutes. Singles rates are computed per interval.
  ToT is **not** stored as an amplitude: it is a crude charge proxy in ns, not a pulse height. It
  goes into the decoded layer and, if wanted, into a separate ToT histogram, never into the `mV`
  amplitude field *(Adjutant's call, to be confirmed by the physicist review)*.
- **Export:** a session's raw event stream as a plain text file in the format the DAQ produced,
  byte for byte from the raw layer, so it can be uploaded to QuarkNet's e-Lab for its analyses.
- **Console acquisition** *(added 2026-12-08 at the contributor's request, as the priority for the
  geomagnetic cutoff rigidity project)*: `quarknet record` takes data from a terminal without a
  daemon; `quarknet sessions` and `quarknet export` read the store (read-only) and write CSV. One
  process at a time per state directory.
- **DAQ fault or real decrease** *(added 2026-12-08, contributor)*: a minute is dropped only on
  evidence of a fault, never for a low count: a pause above max(5 s, 30 mean intervals). Each scaler
  interval also stores the events received, compared with the hardware counter S4 (`daq_check`,
  tolerance max(5, 0.2 %)), and its length by the board's clock (`board_seconds`, from the clock
  word and 1PPS count of the two status lines), which the scaler rates use.
- **Board time base in exports** *(added 2026-12-09, physicist review)*: `triggers.csv` carries the
  event counter and the seconds since the session's first event by the board's 25 MHz clock; the
  export's `sessions.json` carries the configured `site` and notes on what is not corrected (dead
  time, the board's uncalibrated barometer and thermometer). `hours.csv` gives per UTC hour the
  hardware counts over the board's seconds, leaving out intervals with lost events.
- **No minutes from a calibration session** *(added 2026-12-08)*: the board sends no events after
  the `RB` of a calibration point, so the minutes it yielded were false zeros (ADR-006).

### FR4 — Calibration assistant (agent's local panel, plus a CLI equivalent)

A guided page on the agent's local web panel (ADR-007: `localhost`, or reached through an SSH
tunnel), using the panel's existing session-token authentication and form protection. Every
command the assistant sends appears in a visible log, so users can learn what is happening.

- **Threshold scan (fully automatic):** for a chosen channel, step `TL <ch> <mV>` across a range
  and, at each step, reset and read the scalers (`RB` … `DS`) over a fixed time. Plot singles
  (and coincidences) against threshold with ±√N/T error bars, live as points arrive.
- **High-voltage plateau (guided, human in the loop):** for the channel under test, the
  assistant asks the user to set the potentiometer and **type the voltage the multimeter
  shows**, then measures for a fixed time. It plots singles of that channel and its coincidence
  rate with a reference channel against the entered voltage (the manual's multi-counter method).
  It adds points until the user stops.
- **Suggested operating point:** near the start of the plateau, as the manual advises, with the
  reasoning shown. The user accepts or overrides it. *(The plateau-detection rule is the
  builder's choice; it must be deterministic, tested on simulated curves, and explainable in one
  sentence on screen.)* A flat stretch on a still-rising curve is not a plateau: the rule must
  show that the curve is flat, not merely fail to show a slope (amended 2026-11-23 after the
  lab Ch1 scan).
- **Accidental coincidences:** for a 2-fold setup, R_acc ≈ 2·τ·R₀·R₁, with τ the resolving
  half-window, equal to the gate width W (first hit opens a gate of width W; total window 2τ).
  W comes from the gate-width registers at **10 ns per count**, not the 40 ns tick and not the
  60 ns capture window (`GateWidth − PipeLineDelay`); reconcile with SERIAL-FORMATS §6. With more
  than two enabled channels the sum is over enabled channel pairs, 2τ·Σ_(i<j) R_i R_j. It is shown
  next to the measured coincidence rate, never subtracted from raw counts (ADR-006).
  *(amended 2026-11-23 after physicist review)*
- **Consistency check against expectation:** the user enters paddle area and stacking separation.
  Pressure comes, in this order, from (1) a user-entered reference
  pressure or the station long-term mean, (2) a user-entered altitude through the standard
  atmosphere P = 1013.25·(1 − 2.25577e-5·h)^5.25588, (3) the board's sensor only once marked
  calibrated; the source of P is shown, and ±10 hPa goes into the band. *(amended 2026-11-23 after
  physicist review)* The assistant shows the expected coincidence rate as a
  **band** with its assumptions spelled out, next to the measured rate with its coverage (k = 2,
  printed; Garwood Poisson limits for N < 20; T is the live time), and says "consistent"
  or "not consistent within the uncertainty", never "correct". *(amended 2026-11-23 after physicist
  review)* The verdict stays disabled until the foundation's open items O1 and O2 are closed. The expectation model is a pure,
  tested function in `packages/physics`. The foundation document has no acceptance model for two
  stacked paddles at a given separation yet, so T5 first **amends
  `docs/science/THEORETICAL-FOUNDATION.md` §7** and gets it through the `physicist` review. Only
  the consistency check waits for that. The scans, the plateau, and the result do not. Wording follows AGENTS.md: coincidence-mode hardware may speak
  of an aggregate muon rate, never of individual events as muons.
- **Result:** a versioned **Calibration** (ADR-004) for the device: threshold and HV per channel,
  each with origin `suggested` or `manual` and an uncertainty, plus `validFrom`. The plateau data
  and the raw lines of the calibration run are kept. Calibration runs are their own sessions,
  labelled as calibration, so they never mix with science data. Calibrations stay local in this
  spec; uploading them comes with cloud sync.
- A previous calibration can be opened, compared with a new run, and applied (applying it sends
  the thresholds and starts a new session, per FR1).

### FR4b — Command console (requested by the contributor)

For the first steps, and for commands the assistant does not cover (e.g. `ST` with non-default
values, a specific `TL`), a free-form console sends any text command to the DAQ through the
`QuarkNetController` queue and shows the responses.

- **Where:** always in the CLI (`muonhub-agent quarknet console`, through the agent's local control
  channel, so the daemon keeps sole ownership of the port). In the local panel it appears **only
  when `maintenanceMode: true` is set in the agent's configuration** (default `false`).
- **Recorded:** every console command goes into the raw layer as outgoing, with origin `manual`,
  and into the event log.
- **Provenance stays honest:** a command that changes the board's configuration (`TL`, `WC`, `WT`,
  `ST`, `RB`, `RE`, `SA`, and any command the agent does not recognise as a pure query) ends the
  current session and starts a new one, whose configuration is read back from the board. Known
  queries (`DG`, `DS`, `DC`, `DT`, `BA`, `TH`, `TI`, `H1`, `V1`, `V2`) do not.
- **Input checks:** one line at a time, printable ASCII only, bounded length, and no CR/LF
  injection inside a line.

### FR5 — Virtual QuarkNet board (`packages/simulator`)

A `LineSource` with `write()` that answers the FR1 commands with the formats captured in FR0,
emits single- and multi-line event records with plausible singles and coincidence rates, rolls
the 32-bit counter, produces 1PPS counts at a configurable frequency (including drift), and models
how rates respond to threshold and to a simulated HV setting so the calibration assistant can be
tested without the board. Its output is clearly labelled synthetic (spec 0086).

### FR6 — Device type

*(Adjutant's call)* The shared `v2.DeviceType` contract is **not changed in this spec**. It is
mirrored by the Firestore rules (parser kind, time source), so changing it would change the
security rules, which this spec excludes. The `quarknet-6000` definition (4 channels, 115200 baud,
CRLF, GPS + CPLD time, the 16 words with `unverified: true` where FR0 has not confirmed them)
lives in the agent as a typed constant. The agent selects the QuarkNet decoder by that id. Moving
it into the shared catalogue, with the contract and rules change and their negative tests, belongs
to the cloud spec. No geometry default is invented: area and thickness are entered per device.

## Non-functional requirements

- Strict TypeScript, no `any`, ASCII English identifiers, zod at every boundary (serial input,
  panel forms, stored rows).
- `packages/physics` stays pure (no I/O). Numeric tests are mandatory for clock measurement, edge
  timing, accidentals, and the expectation model.
- **Free-tier budget (ADR-005):** none in this spec. Nothing new goes to Firebase.
- **Security (ADR-009):** no Firebase rules change. The panel's calibration routes use the
  existing token and form protection, validate every field, and only send commands from a fixed
  allow-list with validated arguments. Free-form input exists only in the FR4b console: always in
  the CLI, and in the panel only in maintenance mode, which is off by default. Both paths go
  through the `security-reviewer`.

## Data integrity (ADR-006)

- Raw layer: immutable and complete, in both directions.
- Decoded layer and minute records: deterministic and versioned (decoder version), rebuildable
  from raw. Nothing in them is filtered away. Initialising (`00000000`) and `V`-flagged events are
  kept and marked, not dropped.
- Calibration changes future settings only. It never rewrites past data.

## Acceptance criteria

- [ ] CA0: FR0 capture fixtures committed. `SERIAL-FORMATS.md` §6 records the observed response
      grammars and the measured CPLD frequency. *Partly met: fixtures (queries, help, 60 s rate,
      3 min of events) and §6 exist and the 25 MHz clock is verified; the 60-minute capture with
      `ST` reports is pending.*
- [x] CA1: decoder tests on the real fixtures: every event line is classified, multi-line triggers
      are assembled, ToT and multiplicity are computed. Rollover and 1PPS-jump cases come from the
      simulator.
- [x] CA2: the measured CPLD frequency from the fixture is within the FR0 sanity range. Event GPS
      times are monotonic across a rollover. *Frequency check on the real 1PPS words (25 MHz);
      monotonic GPS times across a 32-bit rollover: `apps/agent/src/quarknet/gps-rollover.test.ts`.*
- [x] CA3: `formatWcCommand([0,1],2) === "WC 00 13"`, `([0,1,2,3],2) === "WC 00 1F"`,
      `([0,2,3],3) === "WC 00 2D"`.
- [x] CA4: an end-to-end agent test against the virtual board: start sequence sent, raw lines in
      both directions stored, decoded rows and complete minutes stored, partial minutes discarded.
- [x] CA5: calibration assistant tests against the virtual board: threshold scan and HV plateau
      produce the expected curve, the suggested point is reproducible, and the result is stored as
      a valid `Calibration`.
- [x] CA6: export of a session reproduces its raw event lines byte for byte.
- [ ] CA7: `pnpm typecheck`, `lint`, `build`, `test` green. Reviews by `code-reviewer`,
      `silent-failure-hunter`, `physicist`, and `security-reviewer` applied. *Not yet: the
      whole-branch run and reviews (plan Task 12 steps 2-3) are pending; the physicist review of
      the §7.1 amendment is applied (veto, O1/O2 open). The 2026-12-08/09 console acquisition has
      had all four reviews, applied, and the workspace checks pass (2026-12-09).*

## Validation in practice (LEOPARD)

1. A real calibration of Ch0 and Ch1 done with the assistant, with the plateau plots and the
   consistency verdict kept.
2. At least **24 hours** of continuous local recording, including one USB unplug and replug and
   one agent restart, with no gaps or duplicates beyond those reported. *(Adjutant's proposal; the
   roadmap's 72 h belongs to milestone validation, which the maintainer sets.)*
3. One exported session accepted by e-Lab's upload, if the lab has an e-Lab account.

## Out of scope (next specs)

- Cloud sync of QuarkNet minutes, the public station page (coincidence rate, summary, pressure,
  temperature, GPS location, institution), and network-map entry.
- Uploading calibrations; per-channel singles in the cloud contract.
- Other collaborations' detectors (e.g. water-Cherenkov tanks).

## Tasks

- [x] T1 FR0 capture mode, real capture at LEOPARD, fixtures and findings note. (The 60-minute
      capture is pending, see CA0.)
- [x] T2 Write path and `QuarkNetController` (FR1), plus the virtual board's command handling (FR5).
- [x] T3 Decoder: classifier, assembly, clock, responses (FR2).
- [x] T4 Local tables, minute records, export (FR3). Device type (FR6).
- [ ] T5 Physics: accidentals and the expectation model, with physicist review. (`accidentalRate`
      done; the §7.1 amendment is reviewed but the expectation model and the consistency verdict
      wait for O1/O2.)
- [x] T6 Calibration assistant, panel and CLI (FR4), and the command console (FR4b).
- [ ] T7 Reviews, docs (`SERIAL-FORMATS.md`, user manual page, changelog fragment), validation at
      LEOPARD. (Docs written 2026-11-23; reviews and validation pending.)
