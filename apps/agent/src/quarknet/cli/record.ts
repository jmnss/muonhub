/**
 * `muonhub-agent quarknet record`: continuous acquisition from a terminal (spec 0093 FR3). The agent
 * stores everything; this shows one line per complete minute, says loudly when nothing is being
 * recorded, and ends the session cleanly on Ctrl-C, a closed terminal or the requested time.
 */
import type { QnAgentEvent, QnStatus } from "../agent.js";
import { renderMinute, renderRecordSummary } from "./render.js";

const TICK_MS = 1000;
const REMIND_MS = 60_000;
/** Exit code of a run that ended without recording, or recorded nothing in this long. */
export const NOT_RECORDED_EXIT = 3;
const EMPTY_RUN_MS = 5 * 60_000;
/** Conditions under which the agent stores no minute although the board is connected. */
const BLOCKING = new Set(["quarknet-no-coincidences", "raw-store-failed", "storage-stopped"]);

/** Why nothing is being recorded, or null when it is. */
function notRecording(s: QnStatus, now: number): string | null {
  if (s.phase !== "running" || s.connection !== "connected") {
    return (
      `device ${s.connection}, agent ${s.phase}` +
      (s.lastError === null ? "" : ` (${s.lastError.message})`) +
      ". Retrying; check the cable and the power of the board."
    );
  }
  const c = s.conditions.find((x) => BLOCKING.has(x.code));
  if (c === undefined) return null;
  const mins = Math.max(1, Math.round((now - c.since) / 60_000));
  return `${c.message} (for ${String(mins)} min).`;
}

export interface RecordingAgent {
  status(): QnStatus;
  onEvent(fn: (e: QnAgentEvent) => void): () => void;
  stop(): Promise<void>;
}

export interface RecordOptions {
  /** Stop after this many minutes; without it, until a stop signal. */
  minutes?: number | undefined;
  /** Registers the stop signals (Ctrl-C, terminate, hang-up); returns the function that removes them. */
  onStopSignal: (fn: () => void) => () => void;
  now?: () => number;
}

/**
 * The first stop signal ends the session cleanly. A closed terminal sends hang-up twice at once (the
 * kernel and the shell): repeats are ignored, so the session is still ended. Only a second Ctrl-C,
 * which a person typed, forces the process out.
 */
export function stopSignalHandler(
  stop: () => void,
  exit: (code: number) => void,
): (signal: NodeJS.Signals) => void {
  let seen = false;
  return (signal) => {
    if (!seen) {
      seen = true;
      stop();
    } else if (signal === "SIGINT") {
      exit(130);
    }
  };
}

export async function runRecord(
  agent: RecordingAgent,
  io: { out(line: string): void; err(line: string): void },
  o: RecordOptions,
): Promise<number> {
  const now = o.now ?? Date.now;
  const startedAt = now();
  let minutes = 0;
  let coincidences = 0;
  const off = agent.onEvent((e) => {
    if (e.kind === "minute") {
      minutes += 1;
      coincidences += e.minute.coincidences;
      const s = agent.status();
      io.out(
        renderMinute(e.minute, s.lastScalers, s.session?.config.activeChannels ?? [0, 1, 2, 3]),
      );
      if (e.minute.coincidences === 0) {
        io.err("WARNING: no coincidences in this minute: check the high voltage and the cables.");
      }
    } else if (e.kind === "session-start") {
      io.out(`(session ${e.session.id} started)`);
    } else if (e.kind === "session-end") {
      io.out(`(session ${e.sessionId} ended: ${e.reason})`);
    }
  });

  let removeSignals: () => void = () => undefined;
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve) => {
    removeSignals = o.onStopSignal(resolve);
    let remindAt = now() + REMIND_MS;
    timer = setInterval(() => {
      if (o.minutes !== undefined && now() - startedAt >= o.minutes * 60_000) resolve();
      if (now() < remindAt) return;
      remindAt = now() + REMIND_MS;
      const s = agent.status();
      const why = notRecording(s, now());
      if (why !== null) io.err(`NOT RECORDING: ${why}`);
      for (const c of s.conditions.filter((x) => x.code === "disk-low")) {
        io.err(`WARNING: ${c.message}; recording stops when the disk is nearly full.`);
      }
      for (const c of s.conditions.filter((x) => x.code === "disk-watch-unreadable")) {
        io.err(`WARNING: ${c.message}.`);
      }
    }, TICK_MS);
  });
  clearInterval(timer);
  const endedWithout = notRecording(agent.status(), now());
  io.out("Stopping: ending the session...");
  try {
    await agent.stop();
  } finally {
    off();
    removeSignals();
  }
  io.out(renderRecordSummary(minutes, coincidences));
  if (endedWithout !== null) {
    io.err(`It ended while not recording: ${endedWithout}`);
    return NOT_RECORDED_EXIT;
  }
  if (minutes === 0 && now() - startedAt >= EMPTY_RUN_MS) {
    io.err("No complete minute was recorded in this run.");
    return NOT_RECORDED_EXIT;
  }
  return 0;
}
