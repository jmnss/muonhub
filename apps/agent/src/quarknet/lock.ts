/**
 * One process at a time on a QuarkNet state directory. The serial port already refuses a second
 * opener, but by then a second agent would have closed the first one's open session in the store.
 * The lock is an exclusive SQLite transaction on an empty side file: the operating system releases
 * it when the process ends, however it ends, so there is never a stale lock to delete.
 */
import { join } from "node:path";
import { openNodeSqlite, type SqlDriver } from "../store/sqlite.js";

/** Keeps every held lock reachable: a collected database handle would release it. */
const held = new Set<SqlDriver>();

export async function lockState(stateDir: string): Promise<() => void> {
  const db = await openNodeSqlite(join(stateDir, "agent.lock"));
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (/locked|busy/i.test(error instanceof Error ? error.message : "")) {
      throw new Error(
        `another MuonHub process is already using ${stateDir} (a recording or a calibration): stop it first`,
        { cause: error },
      );
    }
    throw error;
  }
  held.add(db);
  return () => {
    if (held.delete(db)) db.close();
  };
}
