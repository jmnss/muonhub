/**
 * The CLI commands on top of `QnOps` (spec 0093 FR4, FR4b). They are the same whether `QnOps` talks
 * to the running daemon or to an in-process agent. All text comes from render.ts; every command the
 * engine sends is shown as `> CMD`.
 */
import { validateConsoleLine } from "../commands.js";
import { asciiPlot, formatPointsTable } from "../calibration/result.js";
import type { PlateauPoint } from "../calibration/plateau.js";
import { parseVoltageInput } from "../calibration/input.js";
import type { HvView, JobHandlers, QnOps } from "../ops.js";
import { QnOpsError } from "../ops.js";
import {
  HV_PROMPT,
  commandLine,
  parseHvPrompt,
  renderCalibrations,
  renderConsoleResult,
  renderHvInstructions,
  renderScalerPoint,
  renderStatus,
  renderSuggestion,
  renderThresholdSuggestion,
} from "./render.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /** One line typed by the person; null when the input ended (Ctrl-D) or was interrupted. */
  ask(question: string): Promise<string | null>;
  /** Shows a transient status such as a countdown (a TTY rewrites one line; otherwise it prints sparsely). */
  status(text: string): void;
  clearStatus(): void;
  /** Registers a Ctrl-C handler; returns the function that removes it. */
  onInterrupt(fn: () => void): () => void;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs `job` with a countdown and a Ctrl-C that aborts the job on the daemon/agent, then waits for it. */
async function withCountdown<T>(
  ops: QnOps,
  io: CliIo,
  label: string,
  seconds: number,
  job: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  let aborting = false;
  const timer = setInterval(() => {
    const left = Math.max(0, Math.ceil(seconds - (Date.now() - startedAt) / 1000));
    io.status(`${label}: ${String(left)} s left (Ctrl-C aborts)`);
  }, 1000);
  const off = io.onInterrupt(() => {
    if (aborting) {
      io.err(
        "second Ctrl-C: leaving now; the board may keep the calibration settings (run `quarknet status`).",
      );
      process.exit(130);
    }
    aborting = true;
    io.clearStatus();
    io.out("Aborting: stopping the measurement and restoring the configuration...");
    ops.abort().catch((e: unknown) => io.err(`abort failed: ${errMsg(e)}`));
  });
  try {
    return await job();
  } finally {
    clearInterval(timer);
    off();
    io.clearStatus();
  }
}

const handlers = (io: CliIo, extra: Partial<JobHandlers> = {}): JobHandlers => ({
  onCommand: (t) => {
    io.clearStatus();
    io.out(commandLine(t));
  },
  ...extra,
});

export async function runStatus(ops: QnOps, io: CliIo): Promise<number> {
  io.out(renderStatus(await ops.status()));
  return 0;
}

export async function runConsole(ops: QnOps, io: CliIo, send: readonly string[]): Promise<number> {
  const one = async (line: string): Promise<boolean> => {
    const checked = validateConsoleLine(line);
    if (!checked.ok) {
      io.err(`not sent: ${checked.reason}`);
      return false;
    }
    try {
      io.out(renderConsoleResult(await ops.console(line)));
      return true;
    } catch (e) {
      io.err(`error: ${errMsg(e)}`);
      return false;
    }
  };
  if (send.length > 0) {
    let ok = true;
    for (const line of send) ok = (await one(line)) && ok;
    return ok ? 0 : 1;
  }
  io.out(
    "Console: type a board command (for example DS, TL, DG). Each line is sent as typed, one at a time.\n" +
      "Read-only queries stay in the session; any other command starts a new session. 'exit' or Ctrl-D leaves.",
  );
  for (;;) {
    const line = await io.ask("qn> ");
    if (line === null || ["exit", "quit"].includes(line.trim().toLowerCase())) return 0;
    if (line.trim() === "") continue;
    await one(line);
  }
}

export async function runScalers(ops: QnOps, io: CliIo, seconds: number): Promise<number> {
  io.out(
    `Measuring for ${String(seconds)} s: RB resets the counters, DS reads them at the start and at the end.`,
  );
  try {
    const r = await withCountdown(ops, io, "measuring", seconds, () =>
      ops.scalers(seconds, handlers(io)),
    );
    io.out(renderScalerPoint(r.point));
    if (!r.restore.ok)
      io.err(`WARNING: ${r.restore.error ?? "the previous configuration was not restored"}`);
    return 0;
  } catch (e) {
    io.err(`error: ${errMsg(e)}`);
    return 1;
  }
}

const approxDuration = (s: number): string =>
  s < 90 ? `${String(Math.round(s))} s` : `${String(Math.round(s / 60))} min`;

function pointRow(p: PlateauPoint): string {
  return formatPointsTable([p]).split("\n")[1] ?? "";
}

export async function runThreshold(
  ops: QnOps,
  io: CliIo,
  o: { channel: number; fromMv: number; toMv: number; stepMv: number; seconds: number },
): Promise<number> {
  const steps = Math.floor((o.toMv - o.fromMv) / o.stepMv) + 1;
  io.out(
    `Threshold scan of channel ${String(o.channel)}: ${String(o.fromMv)} to ${String(o.toMv)} mV in steps of ${String(o.stepMv)} mV, ` +
      `${String(o.seconds)} s per point (about ${approxDuration(steps * (o.seconds + 3))}). Ctrl-C aborts and restores the configuration.`,
  );
  let first = true;
  try {
    const r = await withCountdown(ops, io, "measuring", o.seconds, () =>
      ops.thresholdScan(
        // Only the request fields: the parsed command also carries its own name.
        {
          channel: o.channel,
          fromMv: o.fromMv,
          toMv: o.toMv,
          stepMv: o.stepMv,
          seconds: o.seconds,
        },
        handlers(io, {
          onPoint: (p) => {
            io.clearStatus();
            if (first) io.out(formatPointsTable([p]).split("\n")[0] ?? "");
            first = false;
            io.out(pointRow(p));
            for (const w of p.warnings) io.out(`  warning: ${w}`);
          },
          onDiscard: (d) => {
            io.clearStatus();
            io.out(`Point at ${String(d.x)} mV discarded (not plotted): ${d.reason}`);
          },
        }),
      ),
    );
    io.out("");
    io.out(formatPointsTable(r.points));
    io.out("");
    io.out(asciiPlot(r.points));
    io.out("");
    io.out(
      r.stopped === "completed"
        ? `Scan completed: ${String(r.points.length)} points.`
        : r.stopped === "aborted"
          ? `Scan aborted after ${String(r.points.length)} points.`
          : `Scan stopped at a discarded point after ${String(r.points.length)} points (a reset means the settings are no longer what the scan believes).`,
    );
    io.out(renderThresholdSuggestion(r.suggestion));
    io.out(
      r.restore.ok
        ? "The previous configuration was restored."
        : `WARNING: ${r.restore.error ?? "the previous configuration was not restored"} (check with: quarknet status)`,
    );
    return r.restore.ok && r.stopped !== "discarded" ? 0 : 1;
  } catch (e) {
    io.err(`error: ${errMsg(e)}`);
    return 1;
  }
}

// ── HV plateau ────────────────────────────────────────────────────────────────────────────────

function showHv(io: CliIo, view: HvView): void {
  if (view.points.length > 0) {
    io.out("");
    io.out(formatPointsTable(view.points));
    io.out("");
    io.out(asciiPlot(view.points));
  }
  for (const d of view.discarded) {
    io.out(`Discarded (not plotted): point at ${String(d.x)} V: ${d.reason}`);
  }
  io.out(renderSuggestion(view.suggestion, "V"));
}

export async function runHv(
  ops: QnOps,
  io: CliIo,
  o: { channel: number; reference: number; seconds: number },
): Promise<number> {
  let view: HvView;
  try {
    view = await ops.hvStart({
      channel: o.channel,
      referenceChannel: o.reference,
      seconds: o.seconds,
    });
  } catch (e) {
    if (e instanceof QnOpsError && e.status === 409) {
      const existing = await ops.hvView().catch(() => null);
      if (existing === null) {
        io.err(`error: ${e.message}`);
        return 1;
      }
      io.out("A plateau session is already open on the daemon; continuing it.");
      view = existing;
    } else {
      io.err(`error: ${errMsg(e)}`);
      return 1;
    }
  }
  io.out(renderHvInstructions(view.channel, view.referenceChannel, view.seconds));
  if (view.points.length > 0) showHv(io, view);

  for (;;) {
    const typed = await io.ask(HV_PROMPT(view.channel));
    if (typed === null) {
      io.out("Input closed: stopping without saving a calibration.");
      await stopQuietly(ops, io);
      return 1;
    }
    const cmd = parseHvPrompt(typed);
    if (cmd.kind === "error") {
      io.err(cmd.reason);
      continue;
    }
    if (cmd.kind === "undo") {
      try {
        view = await ops.hvRemoveLast();
        io.out("Last point removed.");
        showHv(io, view);
      } catch (e) {
        io.err(`error: ${errMsg(e)}`);
      }
      continue;
    }
    if (cmd.kind === "done") {
      const code = await finish(ops, io, view);
      if (code !== null) return code;
      continue;
    }
    io.out(`Measuring at ${String(cmd.volts)} V for ${String(view.seconds)} s.`);
    try {
      const r = await withCountdown(ops, io, `measuring ${String(cmd.volts)} V`, view.seconds, () =>
        ops.hvMeasure(typed, handlers(io)),
      );
      view = r.view;
      if (r.ok) {
        for (const w of r.point.warnings) io.out(`warning: ${w}`);
        showHv(io, view);
      } else {
        io.err(
          r.kind === "input"
            ? r.reason
            : `Point at ${String(cmd.volts)} V discarded and not plotted: ${r.reason}`,
        );
        if (r.kind === "discarded") showHv(io, view);
      }
    } catch (e) {
      io.err(`error: ${errMsg(e)}`);
    }
  }
}

async function stopQuietly(ops: QnOps, io: CliIo): Promise<void> {
  try {
    const r = await ops.hvStop();
    if (!r.ok) io.err(`WARNING: ${r.error ?? "the previous configuration was not restored"}`);
  } catch (e) {
    io.err(`error: ${errMsg(e)}`);
  }
}

/** Returns the exit code when the session is over, or null to go back to the measuring prompt. */
async function finish(ops: QnOps, io: CliIo, view: HvView): Promise<number | null> {
  io.out("");
  io.out(renderSuggestion(view.suggestion, "V"));
  const question =
    view.suggestion === null
      ? "Type a voltage to record, 'x' to discard everything, or 'm' to measure more: "
      : "Accept the suggestion (a), override with your own voltage (type it, e.g. 0.9), discard (x), or measure more (m): ";
  for (;;) {
    const typed = await io.ask(question);
    if (typed === null) {
      io.out("Input closed: stopping without saving a calibration.");
      await stopQuietly(ops, io);
      return 1;
    }
    const t = typed.trim().toLowerCase();
    if (t === "m") return null;
    try {
      if (t === "x" || t === "discard") {
        const r = await ops.hvFinish({ action: "discard" });
        io.out("Discarded: nothing was saved.");
        if (!r.restore.ok)
          io.err(`WARNING: ${r.restore.error ?? "the previous configuration was not restored"}`);
        return 0;
      }
      let req;
      if (t === "a" || t === "accept") {
        if (view.suggestion === null) {
          io.err("There is no suggestion to accept; type a voltage or 'x'.");
          continue;
        }
        req = { action: "accept" } as const;
      } else {
        const v = parseVoltageInput(typed);
        if (!v.ok) {
          io.err(v.reason);
          continue;
        }
        req = { action: "override", volts: typed } as const;
      }
      const r = await ops.hvFinish(req);
      const c = r.calibration;
      if (c !== null) {
        io.out(
          `Saved calibration version ${String(c.version)} (valid from ${new Date(c.validFrom).toISOString()}).`,
        );
        for (const [name, p] of Object.entries(c.parameters)) {
          io.out(
            `  ${name} = ${String(p.value)} ${p.unit} (${p.origin}${p.uncertainty === undefined ? "" : `, +-${String(p.uncertainty)}`})`,
          );
        }
        io.out(
          `Set channel ${String(view.channel)}'s potentiometer to this voltage at the power distribution box: software cannot set it.`,
        );
      }
      if (!r.restore.ok)
        io.err(`WARNING: ${r.restore.error ?? "the previous configuration was not restored"}`);
      return 0;
    } catch (e) {
      io.err(`error: ${errMsg(e)}`);
      if (e instanceof QnOpsError && e.status === 409) continue;
      if (e instanceof QnOpsError && e.status === 400) continue;
      return 1;
    }
  }
}

export async function runCalibrations(
  ops: QnOps,
  io: CliIo,
  apply: number | undefined,
): Promise<number> {
  try {
    if (apply === undefined) {
      io.out(renderCalibrations(await ops.calibrations()));
      return 0;
    }
    const r = await ops.applyCalibration(apply);
    io.out(
      `Applied calibration version ${String(r.version)}: ` +
        Object.entries(r.thresholdsMv)
          .map(([ch, mv]) => `ch${ch} ${String(mv)} mV`)
          .join(", "),
    );
    if (r.newSession !== null) io.out(`(new session: ${r.newSession})`);
    for (const n of r.notes) io.out(`Note: ${n}`);
    return 0;
  } catch (e) {
    io.err(`error: ${errMsg(e)}`);
    return 1;
  }
}
