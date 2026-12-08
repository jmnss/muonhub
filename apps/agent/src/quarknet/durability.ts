/**
 * Group sync for the QuarkNet store. With `synchronous = FULL` every line and every trigger costs a
 * disk sync (about 7 ms measured on a laptop SSD under WSL), which caps the agent near 40 triggers
 * per second there and lower on an SD card: not far above a real two-paddle rate. In WAL mode
 * `NORMAL` keeps the database consistent and loses nothing when the process dies; only a power cut
 * or a system crash can lose the newest commits. The periodic checkpoint bounds that to about
 * `SYNC_EVERY_MS`.
 */
import type { SqlDriver } from "../store/sqlite.js";

export const SYNC_EVERY_MS = 10_000;

/** Returns the function that stops the periodic checkpoint. */
export function groupSync(db: SqlDriver, onError: (error: unknown) => void): () => void {
  db.exec("PRAGMA synchronous = NORMAL");
  const timer = setInterval(() => {
    try {
      db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch (error) {
      onError(error);
    }
  }, SYNC_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
