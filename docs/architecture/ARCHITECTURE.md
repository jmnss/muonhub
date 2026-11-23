# MuonHub v6 — Architecture

> **Status:** target architecture of the v6 rebuild, as decided in ADR-004 to ADR-009
> ([`docs/decisions/`](../decisions/)). The code on `main` is still the first v6 attempt; milestones
> M1 (core + agent) and M2 (web) replace it. The data contracts and storage paths are in
> [`DATA-MODEL.md`](DATA-MODEL.md) (spec 0083). The
> first-attempt architecture is kept in [`docs/archive/first-attempt/`](../archive/first-attempt/).

---

## 1. System context (C4 level 1)

```
                 ┌────────────────────────────── Firebase project `muonhub` (Spark, no cost) ─┐
 Device ─serial─▶ Agent ──sync──▶│  Realtime Database   Firestore   Authentication   Hosting   │
 (CosmicWatch,    (headless       │  (live + series)     (metadata,  (accounts)       (web app) │
  other types)     daemon, SQLite)│                       summaries)  App Check · Cloud Messaging│
                                  └──────────────▲─────────────────────▲──────────────────────────┘
                                                 │                     │
                       Signed-in users ──────────┤                     ├──── Anonymous visitors
                       (owners, collaborators)   │                     │     (public pages, live page)
                                                 │
                       Scheduled jobs (GitHub Actions) — backups to a private vault repository,
                       alerts, usage measurement, external-data ingestion (from M4)
```

External references (read-only, from M4): neutron monitors (NMDB), space-weather services, other open
cosmic-ray datasets.

---

## 2. Containers (C4 level 2)

| Container | Technology | Responsibility |
|---|---|---|
| **Agent** (`apps/agent`) | Node.js 24 daemon (systemd on Linux), TypeScript, `serialport`, SQLite | Reads devices 24/7; keeps **all raw data locally**; builds canonical per-minute records; publishes live data; syncs when online; executes event-level recipes; local web panel on `localhost`; raw-line tee for remote observation; format capture tool. ADR-007. |
| **Web app** (`apps/web`) | Next.js static export on Firebase Hosting, Tailwind, uPlot (Plotly lazy for spectra), MapLibre | Public site (landing, science, live page, network map), dashboards, comparison and calibration tools, administration. |
| **Data-access layer** (`packages/data-provider`) | TypeScript; the **only** place that uses Firebase SDKs | Interfaces + Firebase implementation for metadata, series, live data, and auth. |
| **Contracts** (`packages/shared`) | zod schemas | The shapes of every boundary (device types, streams, records, calibrations, recipes, views). |
| **Physics** (`packages/physics`) | Pure TypeScript, numerically tested | Corrections, statistics, spectra, coincidence analysis, comparison statistics. |
| **Design system** (`packages/ui`) | React + Tailwind tokens | "Observatory Dark" components. |
| **Firebase** | Realtime Database (us-central1), Firestore (nam5), Authentication, Hosting, App Check, Cloud Messaging, Remote Config | Storage, identity, delivery. No Cloud Storage, no Cloud Functions (not available on Spark). ADR-005. |
| **Scheduled jobs** (from M4) | GitHub Actions cron + least-privilege service account | Backups (encrypted, private vault repository), alerts, usage measurement, external data. |

---

## 3. Principles

1. **Raw is immutable; everything else is derived** (ADR-006). Layer 0 raw (agent, local) → layer 1
   canonical (reproducible from raw, versioned parser) → layer 2 derived (recipe-versioned views,
   computed on read or materialised only on explicit request, always labelled).
2. **The agent is the source of truth for raw data.** The cloud holds canonical per-minute records,
   summaries, live windows, and metadata. Full raw upload to the cloud is an admin-gated option.
3. **Free-tier budget is a design input** (ADR-005): long time ranges read rollups; bundles stay
   lean; *(proposed, ADR-005 §6)* anonymous visitors do not hold persistent database connections.
4. **One SDK boundary.** Only `packages/data-provider` talks to Firebase.
5. **Deny by default** (ADR-009). Public data is served from dedicated projections without personal
   data.
6. **Pure core.** `packages/physics` and `packages/shared` have no I/O and are tested first.

---

## 4. Dependency rule

```
apps (web, agent)  ──▶  data-provider  ──▶  shared
        │                                      ▲
        └──────────────▶  physics  ────────────┘
        └──────────────▶  ui
```

Dependencies point inward to the pure core (`shared`, `physics`). Nothing in the core imports a
framework or an SDK.

---

## 5. QuarkNet module of the agent (spec 0093)

The QuarkNet CRMD 6000 is command-driven and bidirectional, so it does not use the one-event-per-line
pipeline of the CosmicWatch path. `apps/agent/src/runtime.ts` starts a dedicated `QuarkNetAgent` when
the device type is `quarknet-6000`; it reuses the source supervisor, line framer, raw layer
(`raw_lines`, both directions), event log and panel server. Nothing in it goes to Firebase yet
(cloud sync is the next spec), and the shared `DeviceType` and `MinuteRecord` contracts are
unchanged.

`apps/agent/src/quarknet/`:

| Modules | Role |
|---|---|
| `commands.ts` | command formatting (`TL`, `WC`, gate, `ST`), classification of queries versus configuration changes, console-line validation |
| `words.ts`, `assembler.ts`, `clock.ts`, `gps-time.ts` | the 16-word event decoder: words, multi-line trigger assembly, CPLD frequency measured from the 1PPS words, GPS-derived event time |
| `responses.ts` | line classifier and parsers for `DS`, `ST`, `DC`, `DT`, `TL`, `TH`, `TI`, `BA`, `DG`, `V1`... |
| `controller.ts` | one command at a time, matched by response shape, with a timeout; failures are surfaced, never defaulted |
| `store.ts`, `minutes.ts`, `export.ts` | local tables (`qn_*`: triggers, scaler intervals, complete minutes, calibrations) and the byte-exact raw export for e-Lab |
| `agent.ts` | the runtime: start sequence, a new session on every reconnect, reset or configuration change, status |
| `calibration/` | the engine: threshold scan, HV plateau, plateau and noise-kink rules, calibration result |
| `ops.ts` | the operations offered to people (console, scalers, scans, calibrations), shared by the CLI and the panel |
| `cli/` | `muonhub-agent quarknet ...`: argument parsing, rendering, standalone mode, client of the control sockets |

`apps/agent/src/panel/quarknet.ts` adds the QuarkNet pages to the local panel (same token, session
cookie, Origin check and CSRF protection as the setup forms).

**Two control sockets** in the 0750 runtime directory (ADR-009): `control.sock` (0660, group
`muonhub`) is read-only (status, list of calibrations); `qn-control.sock` (0600, service user only)
carries everything that can change the board or the store. Group membership alone cannot control the
board. Details: [`../operations/AGENT.md`](../operations/AGENT.md).

Outside the agent: the virtual board in `packages/simulator/src/quarknet/` answers the commands and
emits event lines and scalers, so everything is tested without hardware (output labelled synthetic);
`packages/physics/src/coincidence.ts` holds the pure `accidentalRate`. The expected-rate band and
consistency verdict are not implemented (open items O1, O2 in the theoretical foundation, §7.1).

---

## 6. What is decided later

- The security rules and indexes — spec 0084 (the Realtime Database / Firestore layout is in
  [`DATA-MODEL.md`](DATA-MODEL.md)).
- The public live page mechanism — proposed in ADR-005, measured in M1 before it is built in M2.
- The staging environment (a dedicated project vs. preview channels plus the emulator; preview
  channels still use the production databases) — proposed in the M1 plan.
