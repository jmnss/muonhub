import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteStore, openNodeSqlite, type SqlDriver } from "../store/sqlite.js";
import { groupSync } from "./durability.js";

let dir = "";
let db: SqlDriver;
beforeEach(async () => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "mhg-"));
  db = await openNodeSqlite(join(dir, "agent.db"));
  createSqliteStore(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});
const onDisk = (): boolean => readFileSync(join(dir, "agent.db")).includes("marker-row");

describe("groupSync", () => {
  it("does not sync every commit, but puts everything in the main file every 10 seconds", () => {
    const stop = groupSync(db, () => undefined);
    expect(db.get("PRAGMA synchronous")?.["synchronous"]).toBe(1);
    db.run("INSERT INTO meta (key, value) VALUES ('k', 'marker-row')");
    expect(onDisk()).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(onDisk()).toBe(true);
    stop();
  });

  it("reports a checkpoint that fails and stops when told to", () => {
    const errors: unknown[] = [];
    const broken: SqlDriver = {
      ...db,
      exec: (sql) => {
        if (sql.includes("wal_checkpoint")) throw new Error("disk I/O error");
      },
    };
    const stop = groupSync(broken, (e) => errors.push(e));
    vi.advanceTimersByTime(10_000);
    expect(errors).toHaveLength(1);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(errors).toHaveLength(1);
  });
});
