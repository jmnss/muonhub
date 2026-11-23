# QuarkNet CRMD 6000 on the agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** the LEOPARD QuarkNet 6000 board works end to end on the MuonHub agent, locally. The
agent talks to the DAQ, records every line in both directions, decodes triggers and scalers, stores
complete minutes, exports e-Lab-compatible files, and offers a calibration assistant and a command
console.

**Architecture:** a self-contained `apps/agent/src/quarknet/` module tree with its own runtime
class (`QuarkNetAgent`). It reuses the existing pieces: `SourceSupervisor`, `LineFramer`,
`Reporter`, the `raw_lines` layer, `events_log`, and the panel server. It does not reuse the
CosmicWatch `Agent`/`Pipeline`/`MinuteAggregator`, which are built around one-event-per-line
devices and the shared `MinuteRecord`. `runtime.ts` picks `QuarkNetAgent` when the configured
device type is `quarknet-6000`. Pure decoding and physics live in pure modules with numeric tests.
A virtual board in `packages/simulator` makes everything testable without hardware.

**Tech Stack:** Node 24 LTS, TypeScript strict, zod, vitest, `serialport` 13, `node:sqlite` /
`better-sqlite3` through the existing `SqlDriver`.

**Spec:** [`specs/0093-quarknet-crmd-daq/spec.md`](../../../specs/0093-quarknet-crmd-daq/spec.md)
(approved in the fork 2026-11-18). Read it first; this plan argues from it.

## How it is executed (contributor's decision, 2026-11-18)

- **Trigger:** when the contributor says "ejecuta el plan" / "execute the plan", start at the first
  unchecked task below. Tick each step's box in this file as it is done, and commit the tick with
  the task's commit.
- **Method:** superpowers:subagent-driven-development. **Implementer subagents run on Sonnet**
  (`model: "sonnet"`), one fresh subagent per task, given this plan, the spec, and the task's
  Interfaces block.
- **Reviews are not per task.** A thorough review runs **on Opus** (`model: "opus"`) only at
  important or critical points:
  - after Task 3 (decoder, clock and GPS time: everything downstream depends on it);
  - after Task 8 (agent runtime: sessions, reconnects, raw layer);
  - after Task 9 step 3 (physicist on the foundation amendment);
  - after Task 11 (security-reviewer on the panel, console and control socket);
  - at Task 12 (whole-branch review).

  The Adjutant may add a review when a task turns out riskier than planned, and says so in the
  chat.
- **Hardware steps** (Task 1 step 6, Task 12 step 4) need the contributor and the board. The
  Adjutant prepares them and stops. Tasks 2–11 do not wait for the capture: they use the
  provisional grammars, and the capture is folded in when it lands.
- **Console first (contributor's decision, 2026-11-23):** Task 11 is split. **11a** delivers the
  CLI (`quarknet console`, `quarknet calibrate threshold|hv`, plain-text tables) on top of the
  same engine; **11b** delivers the panel pages and their security review. The board is attached
  to WSL (`/dev/serial/by-id/usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0`).
- **Environment:** Node 24 via nvm (`. ~/.nvm/nvm.sh && nvm use 24`) in every shell that runs
  pnpm.

## In plain words (for the maintainer)

| # | Step | What it delivers |
|---|---|---|
| 0 | Environment | Node 24, dependencies, existing tests green before anything changes |
| 1 | Real capture | The agent's `capture` tool can send commands. A real recording of the LEOPARD board is committed as test data |
| 2 | Commands | Correct `WC`/`TL`/gate commands, and the rule for which commands change the configuration |
| 3 | Event decoder | 16-word lines → triggers with edge times, ToT, multiplicity; clock measured from 1PPS; GPS time |
| 4 | Responses | Every line classified: event, `DS`/`ST`/`BA`/`TH`/`DG`/… response, echo, or malformed |
| 5 | Virtual board | A simulated QuarkNet that answers commands, so everything is testable without hardware |
| 6 | Talking to the board | The serial port can write; commands are queued, answered, or time out visibly |
| 7 | Local storage | Tables for triggers, scaler intervals, complete minutes, calibrations; raw export for e-Lab |
| 8 | QuarkNet agent | Start sequence, a new session on every reconnect or configuration change; runs as the daemon |
| 9 | Physics | Accidental coincidences; expected-rate band after amending the theoretical foundation (physicist review) |
| 10 | Calibration engine | Threshold scan, guided HV plateau, suggested operating point, versioned calibration |
| 11 | Panel and CLI | The assistant's pages, the command console (maintenance mode), CLI equivalents; security review |
| 12 | Close | Docs, all reviews, 24 h validation at LEOPARD on a lab PC |

## Global Constraints

- Node 24 LTS (`.nvmrc` = `24`); pnpm 11 via corepack.
- Strict TypeScript, no `any`, ASCII English identifiers, zod at every boundary (serial input,
  panel forms, stored rows).
- `packages/physics` has no I/O. Numeric tests are mandatory.
- No Firebase rules change; nothing new goes to Firebase; the shared `v2.DeviceType` and
  `v2.MinuteRecord` contracts are unchanged.
- Raw layer is append-only and complete in both directions. Derived rows are deterministic,
  carry `decoderVersion`, and are rebuildable from raw. Absent ≠ 0. Partial first/last minutes
  are discarded. Time-averages, never sums.
- Scientific wording: coincidence rate, singles rate; never call individual events "muons".
- Commits: Conventional Commits in English, **no AI attribution trailer or line** (CLAUDE.md
  rule 4). Branch `feat/quarknet-daq`; push only when the contributor asks.
- Provisional grammars (taken from the manual before FR0) are marked
  `/** PROVISIONAL (manual): replace with FR0 capture */` and their tests are named
  `... (provisional)`.

## Review Focus

1. **No GPS lock for hours** (antenna indoors: `V`, 0–3 satellites). Recording and scalers must
   keep working. Triggers have no GPS time; their minutes are flagged `timing: "partial"`; the
   status says why. The calibration assistant still works (scalers need no GPS). → tests in
   Task 3 (`no GPS time when invalid`) and Task 7 (`untimed triggers flag the minute`).
2. **Board power-cycled or USB replugged mid-session.** The trigger counter restarts, and
   `00000000` initialising lines appear. The session must end, a new one must start with the
   configuration re-sent, and no negative interval or giant gap may be computed across the reset.
   → Task 8 `replug starts a new session and re-sends config`, Task 3 `counter reset is not a
   rollover`.
3. **Command responses interleaved with event lines while `CE` is on.** Responses must be
   matched without losing or misclassifying events. → Task 6 `response amid events`.
4. **Board ignores or garbles a command** (timeout, unknown reply). The start sequence aborts
   visibly. `CE` is never assumed, and the error is in status and the event log. → Task 6
   `timeout rejects and reports`, Task 8 `start sequence failure is visible`.
5. **HV value typed in the local style or with units** (`0,85`, `850 mV`, `0.85V`). Accept
   unambiguous forms, normalise to volts, and reject anything else with a clear message. Never
   silently treat it as 0. → Task 10 `parseVoltageInput`.

---

### Task 0: Environment

- [x] **Step 1:** `nvm install 24 && nvm use 24 && corepack enable`. Expected: `node -v` → `v24.x`.
- [x] **Step 2:** `pnpm install` at the repo root. Expected: exit 0.
- [x] **Step 3:** `pnpm typecheck && pnpm lint && pnpm build && pnpm test`. Expected: all green
      (baseline; record the test counts in the task log). If anything is red before our changes,
      stop and report it. Do not fix the maintainer's code here.
      _Log 2026-11-23:_ typecheck, lint, build green. In the full `pnpm test` run,
      `shared` `serialize.test.ts` "round-trips 10 000 generated records" failed at 7.9 s under
      load (3 GB WSL); run alone, `shared` passes 27/27. Timing flake, not changed here.

### Task 1: Capture with commands, and the real capture (FR0)

**Files:**
- Modify: `apps/agent/src/capture/capture.ts` (add `send` and `transcript` options)
- Modify: `apps/agent/src/cli.ts` (`capture --send "<cmd>" [--send ...] --gap-ms <n>`)
- Create: `apps/agent/src/capture/transcript.ts`
- Test: `apps/agent/src/capture/transcript.test.ts`
- Create (after hardware session): `apps/agent/test-data/quarknet/2026-11-xx-leopard-*.jsonl`
- Modify: `docs/science/SERIAL-FORMATS.md` (new §6 QuarkNet, observed facts only)

**Interfaces:**
- Produces: `interface TranscriptEntry { t: number; dir: "in" | "out"; text: string }` (JSONL,
  one entry per framed line; `in` text is the line without its terminator); `parseTranscript(jsonl:
  string): TranscriptEntry[]` (zod-validated); `serializeTranscript(entries): string`. Later tasks
  load fixtures only through `parseTranscript`.

- [x] **Step 1: Failing tests** in `transcript.test.ts`: round trip `serializeTranscript` →
      `parseTranscript` preserves order and text exactly; a line with `dir: "x"` is rejected; an
      `in` line containing `\r` or `\n` is rejected.
- [x] **Step 2:** `pnpm --filter @muonhub/agent test transcript` → FAIL (module missing).
- [x] **Step 3:** implement `transcript.ts`. Extend `CaptureOptions` with
      `send?: readonly string[]`, `gapMs?: number` (default 1500), `transcript?: boolean`. When
      `send` is given, open the port at the given baud (no baud scan), write each command + `\r\n`
      `gapMs` apart, record outgoing commands as `out` entries, frame incoming bytes with
      `LineFramer` into `in` entries, and keep recording for `minutes`. It still refuses to run
      while the daemon holds the port.
- [x] **Step 4:** tests pass; `pnpm --filter @muonhub/agent typecheck` green.
- [x] **Step 5:** commit `feat(agent): capture can send commands and save a transcript`.
- [x] **Step 6 (contributor, with hardware):** on Windows, `usbipd list`, then
      `usbipd bind --busid <id>` and `usbipd attach --wsl --busid <id>`. In WSL `ls
      /dev/serial/by-id/` shows the board. Run:
      `muonhub-agent capture --port /dev/serial/by-id/<board> --baud 115200 --transcript
      --send CD --send H1 --send H2 --send DG --send DC --send DS --send DT --send BA --send TH
      --send TI --send V1 --send V2 --send "TL 4 300" --send "WC 00 13" --send "ST 3 1"
      --send CE --minutes 70 --out apps/agent/test-data/quarknet/<date>-leopard-start.jsonl`.
      Expected: a JSONL file with `out` commands, their responses, ≥ 60 `ST` reports and event
      lines. **Note:** `TL 4 300` and `WC 00 13` change the board's live settings (not its saved
      memory). The contributor confirms the lab's current values first (`DC`/`DT` replies) and
      restores them afterwards if they differ.
- [x] **Step 7:** write `SERIAL-FORMATS.md` §6 from the capture only: echo behaviour, response
      terminators, the exact text of each response, observed multi-line triggers, and the CPLD
      frequency computed from consecutive 1PPS words (Task 3's `measureCpldHz` can be run on the
      fixture once it exists. Until then, record the raw word values). Mark everything else
      unverified.
- [x] **Step 8:** commit `test(agent): LEOPARD QuarkNet capture fixtures and format notes`.
      _Log 2026-11-23:_ captured in short runs instead of one 70-minute run, without changing the
      board's setup (`TL`/`WC` not sent): queries, help pages, a 60 s `RB`/`DS` rate, 3 min of `CE`.
      Commands end with CR only (`--eol`, default CR). Coordinates zeroed in the fixture. A
      ≥ 60-minute capture with `ST` reports is still to do (validation, Task 12).

### Task 2: Commands (pure)

**Files:**
- Create: `apps/agent/src/quarknet/commands.ts`
- Test: `apps/agent/src/quarknet/commands.test.ts`

**Interfaces:**
- Produces:
  - `formatWcCommand(activeChannels: readonly number[], fold: number): string`
  - `formatGateCommands(gateTicks: number): [string, string]` → `["WC 02 cd", "WC 03 ab"]`
    (`gateTicks` integer 1..0xFFFF, hex uppercase, 2 digits)
  - `formatTlCommand(channel: 0 | 1 | 2 | 3 | 4, thresholdMv: number): string` (integer mV 1..4095;
    the DAQ takes the magnitude, the threshold is negative)
  - `type CommandKind = "query" | "config"`;
    `classifyCommand(line: string): CommandKind` (`query` only for `DG DS DC DT BA TH TI H1 H2 V1
    V2` with no arguments; everything else, including unknown commands, is `config`)
  - `validateConsoleLine(line: string): { ok: true; line: string } | { ok: false; reason: string }`
    (trimmed, 1..64 chars, printable ASCII 0x20–0x7E only)

- [x] **Step 1: Failing tests:**
```ts
expect(formatWcCommand([0, 1], 2)).toBe("WC 00 13");
expect(formatWcCommand([0, 1, 2, 3], 2)).toBe("WC 00 1F");
expect(formatWcCommand([0, 2, 3], 3)).toBe("WC 00 2D");
expect(() => formatWcCommand([0, 1], 3)).toThrow(RangeError);
expect(() => formatWcCommand([4], 1)).toThrow(RangeError);
expect(formatGateCommands(100)).toEqual(["WC 02 64", "WC 03 00"]);
expect(formatTlCommand(2, 500)).toBe("TL 2 500");
expect(classifyCommand("DS")).toBe("query");
expect(classifyCommand("ST 3 5")).toBe("config");
expect(classifyCommand("XYZ")).toBe("config");
expect(validateConsoleLine("TL 0 300\r\nRE").ok).toBe(false);
expect(validateConsoleLine("  DG ")).toEqual({ ok: true, line: "DG" });
```
- [x] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS.
- [x] **Step 5:** commit `feat(agent): QuarkNet command formatting and classification`.

> Adjusted from the 2026-11-23 LEOPARD capture (firmware "Qnet2.5 Vers 1.12"): commands end with CR only (`COMMAND_EOL`); queries are `DG DS DC DT BA TH TI H1 HE HB HS HT V1 V2 V3 TL` (H2 is invalid); `TL` takes positive mV 0..4095; gate ticks are 10 ns register counts (`gateWidthNs`); `parseHexCount` added. The `WC 00 2D` example is `[0,2,3]` with fold 3 (mask bit n = channel n); `[0,1,3]` gives `2B`.

### Task 3: Event decoder, clock, GPS time (pure)

**Files:**
- Create: `apps/agent/src/quarknet/words.ts`, `assembler.ts`, `clock.ts`, `gps-time.ts`
- Test: `apps/agent/src/quarknet/decoder.test.ts`

**Interfaces:**
- Produces:
  - `interface EventWords { trigger: number; edges: readonly number[] /* 8 bytes RE0 FE0 … FE3 */;
    pps: number; gpsTime: string; gpsDate: string; gpsValid: boolean; satellites: number;
    status: number; ppsDelayMs: number }`
  - `decodeEventLine(text: string): EventWords | null` (exactly 16 whitespace words, hex where the
    spec says hex; `null` otherwise, never a partial object)
  - `class CpldClock { observe(pps: number, hostMs: number): void; readonly hz: number | null;
    readonly tickNs: number | null }`. `hz` comes from consecutive *distinct* 1PPS words (mod
    2³²). It is accepted only within `±5 %` of `nominalHz` (constructor option, default from FR0,
    provisional `25_000_000`). A jump outside the range resets `hz` to `null` until two
    consistent seconds follow.
  - `interface ChannelEdge { channel: 0|1|2|3; reNs?: number; feNs?: number; totNs?: number }`
  - `interface AssembledTrigger { trigger: number; lines: number; channels: ChannelEdge[];
    multiplicity: number; words: EventWords[]; initialising: boolean }`
  - `class TriggerAssembler { push(w: EventWords, tickNs: number | null): AssembledTrigger[];
    flush(): AssembledTrigger[] }`. A new trigger starts at RE0 bit 7 (`0x80`). Edge time =
    ((line.trigger − first.trigger) mod 2³²) × tickNs + (byte & 0x1f) × tickNs / 32. An edge is
    valid only with bit 5 (`0x20`). Edge times are `undefined` while `tickNs` is `null`.
  - `eventGpsTimeMs(w: EventWords, clockHz: number | null): number | null` (Appendix D: UTC
    second = round(HHMMSS.mmm + ppsDelayMs/1000), plus ((trigger − pps) mod 2³²) / hz; `null` if
    `!gpsValid`, `hz === null`, or `trigger === 0`)
  - `const DECODER_VERSION = 1`

- [x] **Step 1: Failing tests** using the manual's Figure 33 five lines (copy verbatim from
      `docs/science/SERIAL-FORMATS.md` §6 once added; until then from the spec's source):
      - `decodeEventLine` on line 1 → `trigger 0x80EE0049`, `edges[0] 0x80`, `pps 0x7EB7491F`,
        `gpsTime "202133.242"`, `gpsDate "080803"`, `gpsValid true`, `satellites 4`, `status 2`,
        `ppsDelayMs -389`
      - 15 or 17 words, or a non-hex word 1 → `null`
      - assembler on the five lines → one trigger, `lines 5`, and the channels with valid edges
        per bit 5 (assert the exact set from the sample)
      - `counter reset is not a rollover`: trigger words going `0xFFFFFFF0 → 0x00000010` across a
        line join is a rollover (positive Δ). A new trigger whose word is `00000000` is
        `initialising: true`
      - `CpldClock`: pps words 25 000 000 apart → `hz 25e6`, `tickNs 40`. A jump of 3e7 resets to
        `null`
      - `no GPS time when invalid`: `gpsValid false` → `eventGpsTimeMs` `null`
      - Appendix D worked example: GPS `120124.850`, delay `+150` → second 12:01:25
- [x] **Step 2:** run → FAIL. **Step 3:** implement the four files. **Step 4:** PASS.
- [x] **Step 5:** when the FR0 fixture exists, add `decodes every event line of the LEOPARD
      capture`: every `in` line that is not a response decodes to non-null, and assembled triggers
      have `multiplicity >= 2` for ≥ 99 % (2-fold mode). Record any exception in §6.
- [x] **Step 6:** commit `feat(agent): QuarkNet event decoder, CPLD clock and GPS time`.

> Adjusted from the 2026-11-23 LEOPARD capture: the CPLD clock is confirmed at 25 MHz; word 15 may be one hex digit; word 16 is a signed decimal. Figure 33's text is not in the repository, so the tests use real capture lines instead. In the capture all 1272 triggers (4334 lines, 2 to 5 lines each) are 2-fold coincidences of channels 0 and 1; the GPS is invalid (`V`), so no event gets a GPS time.

### Task 4: Line classifier and response parsers

**Files:**
- Create: `apps/agent/src/quarknet/responses.ts`
- Test: `apps/agent/src/quarknet/responses.test.ts`

**Interfaces:**
- Produces:
  - `type QnLine = { kind: "event"; words: EventWords } | { kind: "response"; response: QnResponse
    } | { kind: "echo"; command: string } | { kind: "malformed"; reason: string }`
  - `type QnResponse = { type: "scalers"; s: [number, number, number, number, number] } | { type:
    "status"; pressureHpa?: number; temperatureC?: number; s?: [number, number, number, number,
    number]; intervalS?: number } | { type: "barometer"; pressureHpa: number } | { type:
    "thermometer"; temperatureC: number } | { type: "gps"; lat?: number; lon?: number; altM?:
    number; satellites?: number; valid: boolean } | { type: "text"; command: string; lines:
    string[] }` (identification/settings kept verbatim as `text`)
  - `classifyLine(text: string, lastCommand: string | null): QnLine`
  - `class ResponseCollector { feed(line: QnLine): QnResponse | null }`, for multi-line responses
    (end rule from FR0; provisional: a fixed per-command line count from the manual's figures)

- [x] **Step 1: Failing tests (provisional)** from the manual: a `DS` reply with
      `S0=00000BCF` → `s[0] === 3023`. A 16-word line → `event`. An echo of `DS` → `echo`.
      `"garbage 12"` → `malformed`. A pressure absent in `ST` stays `undefined`, never 0.
- [x] **Step 2:** FAIL. **Step 3:** implement with `PROVISIONAL` markers. **Step 4:** PASS.
- [x] **Step 5:** after FR0, replace the provisional grammars and add `classifies every line of
      the LEOPARD capture` (no `malformed` except lines listed in §6).
- [x] **Step 6:** commit `feat(agent): QuarkNet line classifier and response parsers`.

### Task 5: Virtual QuarkNet board

**Files:**
- Create: `packages/simulator/src/quarknet/board.ts`, `packages/simulator/src/quarknet/render.ts`
- Modify: `packages/simulator/src/index.ts` (export)
- Test: `packages/simulator/src/quarknet/board.test.ts`

**Interfaces:**
- Produces: `interface VirtualQuarkNetOptions { seed: number; nowMs: () => number; cpldHz?:
  number /* default 25e6 */; cpldDriftHzPerHour?: number; singlesPerMin?: [number, number,
  number, number]; coincidencePerMin?: number; hv?: [number, number, number, number];
  gpsValid?: boolean; speed?: number }`, and `createVirtualQuarkNet(o): VirtualQuarkNet`, where
  `VirtualQuarkNet extends LineSource { write(text: string): Promise<void>; readonly synthetic:
  true; setHv(channel: number, volts: number): void; powerCycle(): void }`. The rates respond to
  threshold (`TL`) and HV through a documented smooth plateau model (sigmoid in HV, falling
  exponential in threshold). The first line is `SYNTHETIC_COMMENT`.

- [x] **Step 1: Failing tests:** after `write("DS\r\n")` the next lines include a scalers reply
      that `classifyLine` parses (import from the agent's test via a fixture string, or duplicate
      the expected text: the simulator must not import the agent). `write("CE")` then 60 s at
      `speed` 60 gives ≈ `coincidencePerMin` triggers (Poisson, seeded, within 4σ). Raising `TL`
      lowers singles. `powerCycle()` emits `00000000` lines first. Same seed → identical output.
- [x] **Step 2:** FAIL. **Step 3:** implement (formats provisional until FR0). **Step 4:** PASS.
- [x] **Step 5:** commit `feat(simulator): virtual QuarkNet 6000 board`.

### Task 6: Write path and command controller

**Files:**
- Modify: `apps/agent/src/sources/types.ts` (`AgentLineSource.write?`)
- Modify: `apps/agent/src/sources/serial.ts` (implement `write` with `port.write` + `drain`)
- Create: `apps/agent/src/quarknet/controller.ts`
- Test: `apps/agent/src/quarknet/controller.test.ts`

**Interfaces:**
- Consumes: `classifyLine`, `ResponseCollector` (Task 4); `createVirtualQuarkNet` (Task 5).
- Produces:
  - `AgentLineSource.write?(text: string): Promise<void>`
  - `class QuarkNetController { constructor(o: { write: (text: string) => Promise<void>;
    onOutgoing: (text: string, origin: "agent" | "manual") => void; now: () => number;
    timeoutMs?: number /* 3000 */ }); send(command: string, origin?: "agent" | "manual"):
    Promise<QnResponse | null>; onLine(line: QnLine): void; readonly busy: boolean }`. Commands
    are queued one at a time and terminated `\r\n`. A response is matched to the head of the
    queue. Commands with no expected reply (`CE`, `CD`, `TL`, `WC`, `RB`, `SA`, `ST`) resolve
    `null` after their echo or a 300 ms settle. A timeout rejects with `QuarkNetTimeoutError`.

- [x] **Step 1: Failing tests** against the virtual board: `send("DS")` resolves a `scalers`
      response. `response amid events`: with `CE` on, a `DS` reply interleaved with event lines
      resolves, and every event line is still passed through as `event`. `timeout rejects and
      reports`: a board that never answers rejects in `timeoutMs`. Two concurrent `send`s are
      written in order, never interleaved. `onOutgoing` is called once per command with its
      origin.
- [x] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS. The existing serial tests still
      pass.
- [x] **Step 5:** commit `feat(agent): serial write path and QuarkNet command controller`.
      _Note 2026-11-23:_ adjusted to the real board: terminator is `COMMAND_EOL` (`\r`), the board echoes
      each command; the controller takes `onUnsolicited`, `onError`, `onLine` callbacks and `feed(text)`;
      multi-line replies end on the collector or a 300 ms idle timer; no-reply commands settle 300 ms
      after the echo.

### Task 7: Local storage, minutes, export

**Files:**
- Create: `apps/agent/src/quarknet/store.ts`, `minutes.ts`, `export.ts`
- Modify: `apps/agent/src/store/types.ts` (`RAW_FLAG_OUTGOING = 8`, `RAW_FLAG_MANUAL = 16`)
- Test: `apps/agent/src/quarknet/store.test.ts`, `minutes.test.ts`, `export.test.ts`

**Interfaces:**
- Consumes: `SqlDriver` (existing), `AssembledTrigger`, `QnResponse`, `DECODER_VERSION`.
- Produces:
  - `class QuarkNetStore { constructor(db: SqlDriver) /* creates tables if absent */;
    insertSession(s: QnSession): void; endSession(id: string, at: number, reason: string): void;
    insertTrigger(sessionId: string, t: StoredTrigger): void; insertScalerInterval(sessionId:
    string, r: ScalerInterval): void; insertMinute(m: QnMinute): "stored" | "duplicate";
    saveCalibration(c: v2.Calibration, plateau: PlateauData): void; latestCalibration(deviceId:
    string): v2.Calibration | null; listCalibrations(deviceId: string): v2.Calibration[];
    triggersBetween(sessionId, fromMs, toMs): StoredTrigger[] }`
  - Tables: `qn_sessions(id PK, device_id, started_at, ended_at, end_reason, purpose
    'science'|'calibration', config JSON)`, `qn_triggers(session_id, seq, host_ts, gps_ms NULL,
    multiplicity, channels JSON, words JSON, decoder_version)`, `qn_scalers(session_id, start_ms,
    end_ms, s0..s4, source 'ST'|'DS')`, `qn_minutes(device_id, ts, session_id, coincidences,
    untimed, timing 'full'|'partial', pressure_hpa NULL, temperature_c NULL, PK(device_id, ts))`,
    `qn_calibrations(device_id, version, body JSON, plateau JSON, PK(device_id, version))`. All
    rows are zod-validated on write and read.
  - `QnSessionConfigSchema` (zod): `{ activeChannels: number[]; fold: number; gateTicks: number;
    thresholdsMv: Record<"0"|"1"|"2"|"3", number>; statusIntervalMin: number; origin: "default" |
    "calibration" | "manual" }`
  - `class QnMinuteBuilder { constructor(o: { deviceId: string; sessionId: string });
    addTrigger(gpsMs: number | null, hostMs: number): void; addEnv(at: number, pressureHpa?:
    number, temperatureC?: number): void; close(atMs: number): QnMinute[] }`. A minute is emitted
    only when complete; the first and last partial minutes are discarded and counted.
  - `exportSessionRaw(store: LocalStore, sessionId: string): string` (incoming raw lines only,
    `\r\n` joined, byte-identical to what the DAQ sent)

- [x] **Step 1: Failing tests:** store round trip for each table. `untimed triggers flag the
      minute`: one trigger with `gpsMs null` → `timing "partial"`, `untimed 1`. The first and last
      partial minutes are not emitted. Pressure is the mean of the readings, and absent when there
      are none (not 0). Export excludes `RAW_FLAG_OUTGOING` lines and reproduces the incoming
      bytes exactly (CA6). Insert of the same minute twice → `"duplicate"`.
- [x] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [x] **Step 5:** commit `feat(agent): QuarkNet local tables, complete minutes and raw export`.

### Task 8: QuarkNet agent and runtime wiring

**Files:**
- Create: `apps/agent/src/quarknet/device-type.ts`, `apps/agent/src/quarknet/agent.ts`
- Modify: `apps/agent/src/runtime.ts` (choose `QuarkNetAgent` for `quarknet-6000`),
  `apps/agent/src/config.ts` (`quarknet?: { config: QnSessionConfig input; maintenanceMode?:
  boolean }`)
- Test: `apps/agent/src/quarknet/agent.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 2–7, `SourceSupervisor`, `LineFramer`, `Reporter`,
  `LocalStore.appendRawLines`.
- Produces:
  - `QUARKNET_6000: v2.DeviceType`-shaped constant **typed by a local interface** (not added to
    `v2.BUILTIN_DEVICE_TYPES`; 4 channels, 115200, CRLF, fields with `unverified: true` where FR0
    has not confirmed them)
  - `class QuarkNetAgent { constructor(d: QuarkNetAgentDeps); start(): Promise<void>; stop():
    Promise<void>; readonly controller: QuarkNetController; readonly store: QuarkNetStore;
    status(): QnStatus; reconfigure(next: QnSessionConfig, purpose: "science" | "calibration"):
    Promise<void>; console(line: string): Promise<QnResponse | null> }`
  - `QnStatus`: connection, session id and purpose, config, clock `hz`, GPS valid/satellites,
    last minute, last scalers, last error.

- [x] **Step 1: Failing tests** against the virtual board (CA4): start sends exactly the FR1
      sequence in order (`CD`, queries, `TL` per active channel, `WC 00 13`, gate, `ST 3 1`, `CE`).
      Raw lines are stored in both directions (outgoing flagged). Triggers, scaler intervals and
      complete minutes are stored; partial minutes discarded. `replug starts a new session and
      re-sends config`: `powerCycle()` → the old session is ended with reason, a new one is
      started, and the full config is re-sent. `start sequence failure is visible`: a board that
      times out on `DC` → no `CE` sent, status `lastError` set, event logged. `reconfigure` ends
      the session and starts one with the new config. `console("ST 3 5")` → new session.
      `console("DS")` → same session.
- [x] **Step 2:** FAIL. **Step 3:** implement. On connect: read back the board's current config
      (origin `default`) when no calibration exists, else apply `latestCalibration`.
      **Step 4:** PASS; the whole agent suite is still green.
- [x] **Step 5:** commit `feat(agent): QuarkNet agent runtime`.
      _Note 2026-11-23:_ adjusted to the real board: start sequence is `CD`, queries (`DG DC DT DS BA TH
      TI V1 TL`, configurable), `TL` per active channel, `WC 00 <xy>`, gate, `ST 3 <n>`, read-back
      (`DC`, `TL`), `CE`. A read-back that disagrees is an error (`quarknet-config-mismatch`). Config
      precedence: `reconfigure` override, else agent config over the board's read-back, with a
      calibration's `thresholdCh<n>Mv` on top. A console command that is not a query ends the session
      and the new one adopts the board's read-back. `Daemon` takes a `DaemonAgent` interface.

### Task 9: Physics: accidentals and the expected band

**Files:**
- Create: `packages/physics/src/coincidence.ts`, `coincidence.test.ts`
- Modify: `packages/physics/src/index.ts`, `docs/science/THEORETICAL-FOUNDATION.md` §7

**Interfaces:**
- Produces: `accidentalRate(r0PerS: number, r1PerS: number, tauS: number): number` (= 2·τ·R₀·R₁);
  `expectedCoincidenceBand(o: { areaCm2: number; separationCm: number; pressureHpa: number }):
  { lowPerMin: number; highPerMin: number; assumptions: string[] }`;
  `coincidenceConsistency(measuredCounts: number, liveS: number, band): "consistent" |
  "below" | "above"` (uses √N).

- [x] **Step 1:** tests for `accidentalRate(10, 10, 1e-6) === 2e-4` and argument validation
      (negative → RangeError). **Step 2:** FAIL → implement → PASS. Commit
      `feat(physics): accidental coincidence rate`.
- [x] **Step 3:** draft the §7 amendment: the acceptance of two stacked paddles at separation d
      (flux model, cos²θ, altitude scaling from pressure), with its uncertainty and stated
      assumptions. Dispatch the `physicist` subagent on it. Apply its findings. **This gates Steps
      4–5 only.**
      *Log (2026-11-23): physicist VETO applied; open items O1/O2 gate Steps 4–5.*
- [ ] **Step 4:** tests from the amended §7 worked example(s) (exact numbers from the document),
      plus `coincidenceConsistency` at the band edges ± 1σ. FAIL → implement → PASS.
- [ ] **Step 5:** commit `feat(physics): expected coincidence band for stacked paddles`.

### Task 10: Calibration engine

**Files:**
- Create: `apps/agent/src/quarknet/calibration/scan.ts`, `plateau.ts`, `result.ts`, `input.ts`
- Test: `apps/agent/src/quarknet/calibration/calibration.test.ts`

**Interfaces:**
- Consumes: `QuarkNetAgent.reconfigure`, `controller.send`, `QuarkNetStore`, `accidentalRate`,
  `expectedCoincidenceBand` (optional: absent before Task 9 step 5).
- Produces:
  - `interface PlateauPoint { x: number /* mV or V */; seconds: number; singles: number[];
    coincidences: number; ratePerMin: number; sigmaPerMin: number; accidentalPerMin?: number }`
  - `runThresholdScan(agent, o: { channel: 0|1|2|3; fromMv: number; toMv: number; stepMv:
    number; seconds: number; onPoint: (p: PlateauPoint) => void; signal: AbortSignal }):
    Promise<PlateauPoint[]>` (per step: `TL`, `RB`, wait `seconds`, `DS`, deltas. The session
    purpose is `calibration`)
  - `measureHvPoint(agent, o: { channel; referenceChannel; volts: number; seconds }):
    Promise<PlateauPoint>`
  - `suggestOperatingPoint(points: PlateauPoint[], metric): OperatingPoint | null`, where
    `OperatingPoint` is `{ x; reason; plateauFromX; plateauToX; pointsInPlateau; slopePerStep;
    slopeUpperPerStep; noiseFromX; uncertainty }` (deterministic. Rule as amended 2026-11-23: the
    first run of ≥ 3 points within 2σ, with a 2 % floor, of the running mean that spans ≥ 0.2 V,
    whose 95 % slope upper bound is ≤ 5 % per 0.1 V, and with no later point higher by > 3σ and
    > 5 %. The suggestion is about 0.1 V above the plateau start. `null` if there is no plateau.
    `reason` is the one-sentence on-screen explanation; see `plateau.ts`)
  - `buildCalibration(o: {...}): v2.Calibration` (parameters `thresholdCh{n}Mv`, `hvCh{n}V`,
    origin `suggested` | `manual`, uncertainty)
  - `parseVoltageInput(s: string): { ok: true; volts: number } | { ok: false; reason: string }`
- A USB loss during a point → that point is discarded and reported, never plotted.

- [x] **Step 1: Failing tests** with the virtual board at high `speed`: the threshold scan
      returns falling singles. An HV scan over the sigmoid → `suggestOperatingPoint` picks the
      same x on every run (seeded) and that x lies at the plateau start ± 1 step. A flat-free
      curve → `null`; a still-rising curve with a flat stretch → `null`. `buildCalibration` output passes `v2.CalibrationSchema`. `parseVoltageInput`:
      `"0,85"` → 0.85, `"850 mV"` → 0.85, `"0.85V"` → 0.85, `"abc"`/`""`/`"-1"` → error.
      `power cycle during a point discards it`.
- [x] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS (CA5).
      _Log 2026-11-23:_ red first (modules missing), then 30 calibration tests green. The plateau
      rule uses a 2 sigma band with a 2 % floor instead of 1 sigma (a true flat curve leaves a
      1 sigma band 32 % of the time; see `plateau.ts`). The scan stops at the first discarded
      point; calibration sessions set `ST 3 255` so a periodic report never resets the scalers
      mid-point.
      _Log 2026-11-23 (69faa8f, then the physicist's review):_ the lab Ch1 scan (0.70-0.88 V,
      rising by about 48 %) was called a plateau at 0.725 V. The rule now requires proof of
      flatness: ≥ 0.2 V wide, a slope upper bound ≤ 5 % per 0.1 V, and no higher later point. The
      suggestion moved to about 0.1 V above the plateau start, and the noise margin went from
      20 % to 100 %. Tests: no plateau on the lab scan at any length, ≤ 2 % false plateaus on 200
      simulated straight rises.
- [x] **Step 5:** commit `feat(agent): QuarkNet calibration engine`.
      _Log 2026-11-23 (threshold rule):_ the plateau rule is right for HV but wrong for threshold
      scans (a real Ch0 scan 300 to 1000 mV had flat coincidences and the rule suggested 300 mV,
      the noisiest setting). Threshold scans now use `suggestThreshold` (`calibration/threshold.ts`):
      the manual's kink of the singles curve (ch. 2, Figure 12), found by a two-segment weighted
      fit of ln(rate), kink = steep slope at least 2x the shallow one and more than 2 sigma apart,
      suggestion = kink + one step, plus a coincidence-drop efficiency warning. On the real Ch0 data
      it returns no suggestion (best bend at 500 mV, slopes 0.21 and 0.149 ln/100 mV: not 2x), and
      says to re-run after the HV plateau or keep 300 mV. HV keeps `suggestOperatingPoint`.

### Task 11: Panel pages, console, CLI

**Files:**
- Create: `apps/agent/src/panel/quarknet.ts` (routes and HTML using the existing `page()` helpers
  and `packages/ui` tokens)
- Modify: `apps/agent/src/panel/server.ts` (mount routes when a `QuarkNetAgent` is running)
- Modify: `apps/agent/src/panel/control.ts` (add `POST /quarknet/console` **only when
  `maintenanceMode` or the CLI console is enabled**; keep `/status.json` unchanged)
- Modify: `apps/agent/src/cli.ts` (`quarknet calibrate threshold|hv ...`, `quarknet console`)
- Test: `apps/agent/src/panel/quarknet.test.ts`

**Interfaces:**
- Consumes: Tasks 8 and 10.
- Produces: routes `GET /quarknet` (status, config, last calibration), `GET|POST
  /quarknet/calibrate/threshold`, `GET|POST /quarknet/calibrate/hv` (step form: voltage input,
  measure, live SVG plot with error bars, suggestion with reason, accept/override, "save to
  board" sends `SA 1` only on an explicit button), `GET /quarknet/calibrations` (list, compare,
  apply), `GET|POST /quarknet/console` (maintenance mode only), and a visible command log on
  every calibration page.

- [x] **Step 1: Failing tests:** every POST without CSRF → 403. `/quarknet/console` → 404 when
      `maintenanceMode` is false. A console line with CR/LF → 400. A threshold form with
      `toMv < fromMv` → 400 with a message. `apply` of a calibration triggers `reconfigure`.
      Plot SVG contains one point per measured step.
- [x] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
      **11a (CLI, done 2026-11-23):** the CLI items of these steps are done and green: the control
      channel rejects CR/LF with 400, `apply` of a calibration triggers `reconfigure`, plus the
      endpoint, renderer, mode-selection and standalone tests (`quarknet/ops.test.ts`,
      `panel/control-quarknet.test.ts`, `quarknet/cli/*.test.ts`). **The panel pages are 11b**: the
      CSRF 403, the `maintenanceMode` 404 for `/quarknet/console`, the threshold form 400 and the
      SVG plot items of Step 1 are still open and Step 5 (security review) waits for them.
      **11b (panel, done 2026-11-23):** `panel/quarknet.ts` and `panel/quarknet.test.ts` (25 tests):
      CSRF 403 on every POST, console 404 unless `maintenanceMode`, CR/LF 400, threshold
      `toMv < fromMv` 400, HV voltage re-render, one SVG marker per point, `SA 1` only after the
      explicit confirm, escaping, apply starts a new session.
- [ ] **Step 5:** dispatch `security-reviewer` on the panel routes and the control-socket
      change. Apply the verified findings. Commit `feat(agent): QuarkNet calibration assistant,
      console and CLI`.

### Task 12: Close

- [x] **Step 1:** docs: `SERIAL-FORMATS.md` §6 final; `docs/user-manual/` page "Calibrating a
      QuarkNet detector" (Spanish-friendly plain English); `docs/architecture/ARCHITECTURE.md`
      (the quarknet module); `changelog.d/quarknet-crmd-daq.added.md`; spec 0093 status
      `in-progress` → tasks ticked.
      _Log 2026-11-23:_ user manual page, architecture section, changelog fragment (the earlier
      `quarknet-agent.added.md` merged into it), spec status, STATUS row and session record written.
      §6 stays open for the 60-minute capture.
- [ ] **Step 2:** `pnpm typecheck && pnpm lint && pnpm build && pnpm test && pnpm format:check`.
      Expected: all green (CA7).
- [x] **Step 3:** whole-branch reviews: `code-reviewer`, `silent-failure-hunter`, `physicist`,
      `docs-auditor`. Apply the verified findings.
      _Log 2026-11-23:_ all four ran on `1161e11~1..HEAD`. Applied: the plateau must prove it is
      flat (physicist F1-F3; d64cf4e); periodic displays around a point, a failed switch into
      calibration, and RB live time (8c07996); the CPLD clock at low trigger rates, the gate-based
      continuation window, the panel calibrations error and the CLI config error (0644881); the
      docs-auditor findings (d64cf4e). Open: the board-silence limit (below). Step 2 is re-run
      after the contributor's HV measurements, when `dist` may be rebuilt.
- [ ] **Step 4 (contributor, LEOPARD):** a real calibration of Ch0 and Ch1 with the assistant
      (keep the plots and the verdict); then the agent on a lab Linux PC or Raspberry Pi as a
      systemd service for ≥ 24 h, including one USB unplug/replug and one `systemctl restart`.
      Expected: no gaps or duplicates beyond those reported; sessions split exactly at the
      replug and the restart.
- [ ] **Step 5:** write `docs/audit/<date>-QUARKNET-VALIDATION.md` with the results, then tell
      the contributor it is ready to present to the maintainer.
