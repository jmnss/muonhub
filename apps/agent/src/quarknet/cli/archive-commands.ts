/** `quarknet sessions` and `quarknet export`: the recorded data, without the board. */
import { resolve } from "node:path";
import { exportArchive, listSessions, openArchive, selectSessions } from "../archive.js";
import { renderSessions } from "./render.js";

type Out = { out(line: string): void };

export async function runSessions(stateDir: string, io: Out, all: boolean): Promise<number> {
  const db = await openArchive(stateDir);
  try {
    const list = listSessions(db);
    const shown = all ? list : list.filter((s) => s.minutes > 0 || s.endedAt === null);
    io.out(renderSessions(shown, Date.now()));
    if (shown.length < list.length) {
      io.out(
        `${String(list.length - shown.length)} more without a complete science minute (calibration or very short): --all shows them.`,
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
  },
): Promise<number> {
  const db = await openArchive(stateDir);
  try {
    const sessions = selectSessions(listSessions(db), o);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
    const outDir = resolve(o.out ?? `quarknet-export-${stamp}Z`);
    const files = exportArchive(db, { sessions, outDir, triggers: o.triggers, raw: o.raw });
    io.out(`Exported ${String(sessions.length)} sessions to ${outDir}: ${files.join(", ")}`);
    return 0;
  } finally {
    db.close();
  }
}
