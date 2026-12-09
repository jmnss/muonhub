/** `quarknet sessions` and `quarknet export`: the recorded data, without the board. */
import { resolve } from "node:path";
import {
  exportArchive,
  listSessions,
  openArchive,
  selectSessions,
  type SessionSummary,
} from "../archive.js";
import type { QuarkNetSite } from "../../config.js";
import { renderSessions } from "./render.js";

type Out = { out(line: string): void };

/** Shorter than this, a science session without a complete minute is only a start that was cut. */
const SHORT_MS = 5 * 60_000;

/**
 * The sessions `sessions` lists. Hidden without `--all`: calibration sessions and science sessions
 * too short to hold a minute. A longer science session without one stays: it is a fault to see.
 */
export function sessionsShown(
  list: readonly SessionSummary[],
  all: boolean,
): { shown: SessionSummary[]; hidden: number } {
  const shown = list.filter(
    (s) =>
      all ||
      s.minutes > 0 ||
      s.endedAt === null ||
      (s.purpose === "science" && s.endedAt - s.startedAt >= SHORT_MS),
  );
  return { shown, hidden: list.length - shown.length };
}

export async function runSessions(stateDir: string, io: Out, all: boolean): Promise<number> {
  const db = await openArchive(stateDir);
  try {
    const list = listSessions(db);
    const { shown, hidden } = sessionsShown(list, all);
    io.out(renderSessions(shown, Date.now()));
    const faulty = shown.filter(
      (s) => s.purpose === "science" && s.minutes === 0 && s.endedAt !== null,
    );
    for (const s of faulty) {
      io.out(
        `Session ${s.id.slice(0, 8)} recorded for ${(((s.endedAt ?? 0) - s.startedAt) / 3_600_000).toFixed(2)} h ` +
          `without a complete minute (${String(s.triggers)} events kept): the warnings printed while it recorded say why.`,
      );
    }
    if (hidden > 0) {
      io.out(
        `${String(hidden)} more: calibration sessions, or science sessions under 5 min without a complete minute. --all shows them.`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

export async function runExport(
  stateDir: string,
  io: Out,
  o: {
    ids: string[];
    out?: string;
    since?: number;
    until?: number;
    triggers: boolean;
    raw: boolean;
    site?: QuarkNetSite | undefined;
  },
): Promise<number> {
  const db = await openArchive(stateDir);
  try {
    const sessions = selectSessions(listSessions(db), o);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
    const outDir = resolve(o.out ?? `quarknet-export-${stamp}Z`);
    const files = exportArchive(db, {
      sessions,
      outDir,
      triggers: o.triggers,
      raw: o.raw,
      site: o.site,
    });
    io.out(`Exported ${String(sessions.length)} sessions to ${outDir}: ${files.join(", ")}`);
    if (o.site === undefined) {
      io.out(
        "No site in the configuration: add quarknet.site (place, altitude, axis, paddles) so the data says where it was measured.",
      );
    }
    return 0;
  } finally {
    db.close();
  }
}
