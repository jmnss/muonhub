# Agent operations guide

How to install, run, observe, and recover the MuonHub agent on a Linux machine (Ubuntu x64 first).
Spec: [`specs/0087-agent-daemon/spec.md`](../../specs/0087-agent-daemon/spec.md); decision:
[ADR-007](../decisions/adr/007-agent-runtime-headless-daemon.md). Code: [`apps/agent`](../../apps/agent).

## What runs where

| Item | Location |
|---|---|
| Service | `muonhub-agent.service`, user `muonhub`, groups `muonhub` + `dialout` |
| Node runtime | `/opt/muonhub/node` (official bundle, checksum verified by the installer) |
| Agent code | `/opt/muonhub/agent` |
| Configuration | `/etc/muonhub/agent.json` (root:muonhub, 0640) |
| State (private, 0700) | `/var/lib/muonhub`: `agent.db` (SQLite, all raw lines), `credentials` (refresh token, 0600), `panel-token` (0600), `binding.json`, `raw/*.log` |
| Runtime (0750, group `muonhub`) | `/run/muonhub/raw.sock` (raw mirror) `control.sock` (read-only: `muonhub-agent status`, QuarkNet queries), both 0660, and, on a QuarkNet agent, `qn-control.sock` (board control), **0600, service user only** |
| Panel port | `muonhub-agent-panel.socket` holds `127.0.0.1:8787` and passes it to the daemon (socket activation), so the port stays reserved across restarts |
| Command | `/usr/local/bin/muonhub-agent` |

## Install (Ubuntu x64)

On a build machine (or the target, if it has Node 24 and pnpm 11):

```bash
pnpm install && pnpm build
pnpm --filter @muonhub/agent deploy --prod /tmp/agent-bundle     # self-contained, production deps only
tar -czf agent-bundle.tar.gz -C /tmp agent-bundle
```

Copy `agent-bundle.tar.gz` and `apps/agent/deploy/` to the target and run:

```bash
sudo ./deploy/install.sh --bundle agent-bundle.tar.gz \
     --serial /dev/serial/by-id/usb-...      # stable path of the detector
     [--bundle-sha256 <hex>]                  # refuse the bundle unless this SHA-256 matches
```

`--serial` must match `^/dev/serial/by-id/[A-Za-z0-9._:+-]+$`. Record the bundle hash when you build it
(`sha256sum agent-bundle.tar.gz`) and pass it with `--bundle-sha256` when the file travels.

The installer downloads the Node.js 24 bundle and **refuses to continue unless its SHA-256 matches the
published `SHASUMS256.txt`** and, when `gpg` is installed, **stops if the GPG signature of that file cannot be verified**
(import the [Node release keys](https://github.com/nodejs/release-keys) first; `--skip-gpg` is an
explicit opt-out). It extracts the runtime without the archive's owners and makes it `root:root`, creates the `muonhub` user (group `dialout`), installs the hardened unit, and starts the
service once `/etc/muonhub/agent.json` has no `REPLACE` placeholders left. Find the serial path with
`ls -l /dev/serial/by-id/`. Never configure `/dev/ttyACM0`: the number changes on replug.

Configuration reference: `deploy/agent.example.json` and `apps/agent/src/config.ts` (validated at
start; unknown keys are rejected). The device type is one of the built-in ones (`munra`,
`cosmicwatch-v3x`, `cosmicwatch-v2`). Baud rate comes from the device type (9600) unless `source.baud`
is set.

## QuarkNet CRMD 6000 (spec 0093)

Set `"deviceType": "quarknet-6000"` and a `quarknet` block. Everything in it is optional; a value
left out is read back from the board at session start and kept (session origin `default`), never
invented. The LEOPARD station has channels 0 and 1 connected and a 2-fold coincidence, which differs
from the board's power-up state (`C0=17`, channels 0, 1, 2):

```json
{
  "deviceType": "quarknet-6000",
  "source": { "kind": "serial", "path": "/dev/serial/by-id/usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0" },
  "quarknet": {
    "activeChannels": [0, 1],
    "fold": 2,
    "thresholdsMv": { "0": 650, "1": 925 },
    "statusIntervalMin": 1,
    "maintenanceMode": false,
    "site": { "name": "LEOPARD", "altitudeM": 2320, "axisZenithDeg": 0 }
  }
}
```

`site` (optional: `name`, `latitudeDeg`, `longitudeDeg`, `altitudeM`, `axisZenithDeg`,
`axisAzimuthDeg`, `paddleAreaCm2`, `separationCm`, `absorber`, `notes`) is copied into every
export's `sessions.json`; it is not sent to the board.

`fold` 2 with channels 0 and 1 is sent as `WC 00 13`; `gateTicks` counts 10 ns register units. The
agent sends `CD`, the read-only queries (`startupQueries`, default `DG DC DT DS BA TH TI V1 TL`), `TL`
per active channel, `WC 00`, the gate, `ST 3 <n>`, reads `DC`/`TL` back, and only then `CE`. A
timeout, a `Syntax Err?` or a read-back that disagrees stops the sequence: counting is not enabled,
the status shows `quarknet.lastError`, the event log gets an error row, and the agent retries with
backoff. Every reconnect, board reset or configuration change is a new session. Cloud sync is not
wired for this device type yet; everything is stored in `agent.db` (`qn_*` tables and the raw layer).
The QuarkNet store syncs to disk every 10 s instead of at every line (`synchronous = NORMAL` in WAL
mode): a killed process loses nothing that was stored, a power cut loses about 10 s. A calibration
session yields no per-minute records. Under WSL the free-space guard also watches `/mnt/c`; set
`"disk": { "watch": ["/mnt/d"] }` when the distribution lives on another Windows drive. A watched
drive that cannot be read raises `disk-watch-unreadable` and is left out; the state directory's own
disk is always guarded.
A minute is withheld until a coincidence after its end shows the acquisition still worked; a pause
longer than max(5 s, 30 mean intervals) removes the minutes it touches (`quarknet-daq-stall`), and
while the board answers but sends no coincidence the condition `quarknet-no-coincidences` is raised.
Each periodic scaler interval stores the events received and its length by the board's clock, so
`quarknet-events-lost` reports lines lost between board and computer.

### QuarkNet command line: console, scalers, calibration, recording and export

`muonhub-agent quarknet <command>` (built path: `node apps/agent/dist/cli.js quarknet ...`).
The daemon keeps sole ownership of the serial port (ADR-007), so there are two ways in:

- **A. Through the running daemon.** The CLI talks to the daemon over Unix sockets (local only, no
  TCP, no token) in the 0750 runtime directory. `control.sock` (0660, group `muonhub`) is
  read-only: `quarknet status` and the `calibrations` list work for any group member. Every command
  that can change the board or the store (console, scalers, threshold, hv, `calibrations --apply`)
  uses `qn-control.sock` (mode 0600, owner = the service user): on a lab install run
  `sudo -u <service user> muonhub-agent quarknet ...`. Group membership is not enough, by design
  (ADR-009).
- **B. Standalone**, when no daemon answers on the socket: add `--port <serial device>` and the CLI
  opens the port itself, with the same code and the same local database as the daemon. Stop the
  daemon first; the operating system's port lock refuses a second opener. The agent then runs its
  normal start sequence (`CD`, queries, `TL`/`WC`/gate/`ST`, `CE`) before your command, and ends the
  session when the command ends.

The CLI uses A when the socket answers, else B when `--port` is given or a configuration other than
`/etc/muonhub/agent.json` names the source, else it explains what to do. `scripts/quarknet <command>`
is the same with the right Node version. One process at a time uses a state directory
(`agent.lock`); the lock disappears with its process.
A socket that exists but refuses you (including a runtime directory you cannot search) is an error, never a reason to open the port.

Configuration in mode B: the agent configuration file when it exists (`--config`, else
`MUONHUB_AGENT_CONFIG`, else `/etc/muonhub/agent.json`, else `~/.config/muonhub/agent.json`), with `--port` replacing its `source`. The
state (SQLite `agent.db`) is in its `stateDir`; if that is not writable for you, pass
`--state-dir <dir>` (or run as the service user). With no configuration file at all, `--port` alone
is enough and the state goes to `${XDG_STATE_HOME:-~/.local/state}/muonhub`. A minimal file for the
LEOPARD board on a workstation (save as `~/.config/muonhub/agent.json`):

```json
{
  "deviceType": "quarknet-6000",
  "stateDir": "/home/USER/.local/state/muonhub",
  "runtimeDir": "/home/USER/.local/state/muonhub",
  "source": { "kind": "serial", "path": "/dev/serial/by-id/usb-Silicon_Labs_CP2102_USB_to_UART_Bridge_Controller_0001-if00-port0" },
  "panel": { "enabled": false },
  "mirror": { "enabled": false },
  "quarknet": { "activeChannels": [0, 1], "fold": 2, "thresholdsMv": { "0": 650, "1": 925 } }
}
```

| Command | What it does |
|---|---|
| `quarknet status` | session and purpose, channels, fold, thresholds, gate, clock Hz, GPS, last scaler line with rates ± sqrt(N)/T, last error, gaps/late/orphans |
| `quarknet console` | interactive prompt; one line at a time, printable ASCII, at most 64 characters, no CR/LF. Queries stay in the session; any other command prints `(new session: ...)`. `exit` or Ctrl-D leaves |
| `quarknet console --send "DS" --send "TL"` | the same, non-interactive |
| `quarknet scalers [--seconds 60]` | one `RB` ... `DS` measurement: hex and decimal counts, rate per minute ± sigma, expected accidentals, the interval by the board's CPLD S5 clock (used for the rates) and the host-time cross-check |
| `quarknet calibrate threshold --channel N --from MV --to MV --step MV [--seconds 10]` | threshold scan, each point live, table and text plot at the end. Ctrl-C aborts and restores the configuration |
| `quarknet calibrate hv --channel N --reference M [--seconds 120]` | guided plateau: you type the voltage read at the power distribution box (`0.85`, `0,85`, `850 mV`); `u` undoes the last point, `d` finishes; accept the suggestion, override with your voltage, or discard. With no plateau (at least 0.2 V flat, slope below 5 % per 0.1 V), or a still-rising curve, there is no suggestion. Saves a versioned calibration |
| `quarknet record [--minutes N]` | continuous acquisition in this terminal (mode B; with a daemon running, the daemon already records): one line per complete minute, `NOT RECORDING` while no minute can be stored (board away, no coincidences, store failed), a clean end on Ctrl-C, SIGTERM or SIGHUP, exit code 3 when it recorded nothing |
| `quarknet sessions [--all]` | stored sessions with minutes, coincidences and mean rate. Reads the database only (read-only), also during a recording |
| `quarknet export [--session ID]... [--since UTC] [--until UTC] [--out DIR] [--triggers] [--raw]` | `minutes.csv`, `scalers.csv`, `hours.csv`, `sessions.json`, and on request `triggers.csv` and the raw board text. Owner-only files; refuses a non-empty directory, a link, or another user's directory ([guide](../user-manual/RECORDING-WITH-A-QUARKNET-DETECTOR.md)) |
| `quarknet calibrations [--apply VERSION]` | list stored calibrations, or apply one's thresholds (starts a new session; HV values are reminders: set them by hand) |

Every command the CLI causes is printed as `> CMD`, and is stored in the raw layer (console lines
are flagged as manual). Calibration runs are their own session (purpose `calibration`) and the
previous configuration is restored at the end. A point discarded by a board reset or another
command is shown as discarded and never plotted.

### QuarkNet pages of the local panel

With a QuarkNet device the panel (same token, session cookie, Origin check and per-session CSRF
token as the setup forms; every POST needs all of them) adds, under **QuarkNet** (`/quarknet`):

| Page | What it does |
|---|---|
| `/quarknet` | status: session and purpose, configuration, clock, GPS, last scaler interval with rates ± sqrt(N)/T, last error, gaps/late/orphans, last calibration, and the separate "Save to board" button |
| `/quarknet/scalers` | one `RB`...`DS` point: counts in hex and decimal, rate ± sigma, expected accidentals |
| `/quarknet/calibrate/threshold` | threshold scan form (channel, from, to, step, seconds), live progress, plot with error bars |
| `/quarknet/calibrate/hv` | HV plateau: manual's procedure, optional "set all thresholds to 300 mV first" (checked by default), voltage input (`0.85`, `0,85`, `850 mV`), live plots of coincidences and singles, suggestion with reason (none when there is no plateau or the curve is still rising), accept / override / discard / undo |
| `/quarknet/calibrations` | stored versions, compare two side by side (`?a=1&b=2`), apply (thresholds, new session; HV is shown as a reminder only) |
| `/quarknet/console` | **404 unless `maintenanceMode` is true.** One printable-ASCII line (at most 64 characters, no CR/LF); the command and the reply are shown |
| `/quarknet/progress.json` | state of the running job (the pages refresh themselves every 5 s while it runs) |

Every calibration page shows the command log (`> CMD`, newest last) of what was written to the
board. Only fixed actions with validated fields are accepted; free text reaches the board only
through the maintenance-mode console. `SA 1` (store the settings in the board's memory) is sent only
by "Save to board", after a confirmation page, and only when no calibration session is open; no
calibration action sends it.

## First-time setup (sign in, station, device, stream)

```bash
sudo muonhub-agent panel-url        # prints http://127.0.0.1:8787/auth?token=...
muonhub-agent status                # status JSON over /run/muonhub/control.sock (root or group muonhub)
ssh -L 8787:localhost:8787 <host>   # from your laptop, then open the printed address
```

**Panel port protection.** The installer enables `muonhub-agent-panel.socket`; systemd keeps
`127.0.0.1:8787` bound and passes it to the daemon, so another local user cannot take the port while
the daemon restarts and collect the token. If you change `panel.port`, edit `ListenStream` in the
socket unit as well. Without systemd (development), `panel-url` verifies through `/proc` that the
process listening on the port runs as `muonhub` (or is systemd) and refuses to print the token
otherwise; `--skip-listener-check` disables this for a dev run. A wrong token costs the caller a
short delay; there is no lockout, so nobody can lock the administrator out.

The token is exchanged once for a session cookie and disappears from the address bar. It is never
written to the journal; do not share the URL. In **Setup**: sign in, pick or create a station
(**visibility has no default; choose it**, and the public location precision), then the device (type,
geometry) and stream. The password is used once and discarded; only a refresh token is kept in
`/var/lib/muonhub/credentials` (mode 0600). The agent restarts itself to bind the new stream.

**Which account.** The recommended identity is a **dedicated per-machine account** (for example
`agent-usfq-lab@...`) that the station owner adds as an **editor**. The owner revokes the machine at
any time by removing that membership. Using the owner's own account works but a compromised machine
would then control the whole account. No service-account or admin keys exist on the machine.

## Observe

```bash
systemctl status muonhub-agent
journalctl -u muonhub-agent -f            # errors: journalctl -u muonhub-agent -p err
sudo muonhub-agent status                 # JSON status of the running daemon
tail -f /var/lib/muonhub/raw/$(date -u +%F).log        # every raw line, daily files (needs access to the state dir)
sudo -u muonhub socat - UNIX-CONNECT:/run/muonhub/raw.sock   # live raw mirror, no need to stop the agent
```

Status labels you must not confuse: **device disconnected** (port gone, retrying 1 s to 30 s),
**device silent** (port open, no bytes for the silence window, default 120 s; after a second window the
port is reopened), and a **measured low rate** (data flowing). A silent device never produces
"zero-count" minutes. Other alarms shown in the panel and written to the journal at error level:
signed out, parked items, disk low, storage stopped, clock not synchronized, port busy (panel,
v5 bridge), restarts.

## Recovery runbook

| Symptom | What it means | Action |
|---|---|---|
| "signed out - data stored locally" | No valid session (reboot without restore, token revoked, password changed). Recording continues; the outbox is **paused**, nothing is parked or lost. | Panel > Setup > sign in again. Pending items upload once, in order. |
| Parked items (panel > Outbox, alarm after 1 h) | The backend rejected a write with a valid session (permission, validation, conflict). Never retried blindly, never dropped, does not block later items. | Read the reason; fix rights/data; **Retry** in the panel or `sudo -u muonhub muonhub-agent outbox retry`. **Export** as JSON lines with `outbox export file.jsonl`. |
| "disk low" | Free space under 2 GB (configurable). | Free space. At 200 MB the session ends with `storageError` and acquisition stops cleanly (no restart loop); it resumes when space is available again. Raw data is never deleted by the agent. |
| "device silent" | Port open, nothing arriving. | Check the detector power and cable; the agent reopens the port by itself. |
| "v5 bridge port busy" / panel port busy | Another process holds 8765 (for example the old Python bridge), or 8787 in a run without the socket unit. Recording is unaffected. | Stop the other process; the agent retries every 10 s. |
| Machine rebooted, clock not yet synchronized | Minutes are **held** until `timedatectl` reports `NTPSynchronized=yes` (up to 10 min); after that they are produced with `timeProvenance.source: "none"`, never labelled `ntp`. | Check NTP (`timedatectl`, `chronyc tracking`). |
| Process killed or power cut | On start the open session is closed (`powerLoss` if the last raw line predates the boot, otherwise `unknown`), the minute that was only in memory is counted as discarded, and the hour summary is rebuilt from the minutes stored locally. Raw lines remain. | None. |

## Revoke a machine

1. Remove the agent account's membership of the station (or disable the account, or change its
   password, in Firebase Authentication). Its writes are denied from then on.
2. On the machine: `sudo systemctl stop muonhub-agent && sudo rm /var/lib/muonhub/credentials`.
   The stored refresh token is useless once the account is removed or disabled.

## Capture a new device format

```bash
sudo systemctl stop muonhub-agent     # only one process may hold the port
muonhub-agent capture --port /dev/serial/by-id/usb-... --baud auto --minutes 2 --out capture.raw
# while the daemon runs, read its raw mirror instead:
muonhub-agent capture --from-socket /run/muonhub/raw.sock --minutes 2 --out capture.raw
```

It scans 9600, 19200, 38400, 57600 and 115200 baud, prints a hex dump and per-column statistics
(numeric range, monotonic, constant), **proposes** a device type (a suggestion only), and writes the
raw bytes as a test fixture. It refuses to run while the daemon holds the same port.

## v5 compatibility bridge

For the period until the M7 cutover the agent can serve the v5 website: set
`"bridge": {"enabled": true, "port": 8765}`. It speaks exactly the v5 protocol
(`bridge_info`, one `serial_data` per raw line, `ping`/`pong`, `status`), listens on `127.0.0.1` only,
checks `Host` and `Origin` (allowlist `bridge.allowedOrigins`; a missing `Origin` is refused and `"null"` is not allowed unless you add it explicitly), accepts only `ping` and `status`, caps
frames at 4 KB and clients at 4, and disconnects slow clients. Stop the old Python bridge first: both
cannot hold port 8765.

## 72-hour validation (spec 0087)

On the lab PC, with the real CosmicWatch: USB unplug/replug (remote `unbind`/`bind`, and once
physically), a one-hour network cut (a temporary firewall rule blocking only Firebase hosts), an agent
restart and a machine reboot. Pass criteria: only complete minutes; gaps exactly at the disruption
windows; zero duplicates; cloud minute counts equal the local raw log counts per minute; nothing lost
across the offline hour; session restored after the reboot without manual action; v5 kept recording
through the bridge; measured writes and bytes per stream-day recorded in `docs/audit/`.

## Free-tier budget (ADR-005), per stream-day (estimates; measured in step 10)

About 1 440 minute records, 17 280 live batches (5 s), 1 440 status heartbeats on the Realtime
Database; about 24 day-summary updates and a few session writes on Firestore; one persistent
connection per agent. The live window is bounded at 10 minutes. Live batches and heartbeats are best
effort and are not queued: a failed one is dropped and counted (`droppedLiveBatches`,
`droppedHeartbeats`).
