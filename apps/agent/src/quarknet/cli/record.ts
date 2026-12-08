/**
 * `muonhub-agent quarknet record`: continuous acquisition from a terminal (spec 0093 FR3). The agent
 * stores everything; this shows one line per complete minute, says loudly when nothing is being
 * recorded, and ends the session cleanly on Ctrl-C, a closed terminal or the requested time.
 */
import type { QnAgentEvent, QnStatus } from "../agent.js";
import { renderMinute, renderRecordSummary } from "./render.js";

const TICK_MS = 1000;
const REMIND_MS = 60_000;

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
      if (s.phase !== "running" || s.connection !== "connected") {
        io.err(
          `NOT RECORDING: device ${s.connection}, agent ${s.phase}` +
            (s.lastError === null ? "" : ` (${s.lastError.message})`) +
            ". Retrying; check the cable and the power of the board.",
        );
      }
    }, TICK_MS);
  });
  clearInterval(timer);
  io.out("Stopping: ending the session...");
  try {
    await agent.stop();
  } finally {
    off();
    removeSignals();
  }
  io.out(renderRecordSummary(minutes, coincidences));
  return 0;
}
