import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runtimeDirOf } from "./main.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mhcli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("runtimeDirOf (where the CLI looks for the daemon's sockets)", () => {
  it("uses the default runtime directory only when there is no configuration file", async () => {
    expect(await runtimeDirOf(join(dir, "none.json"), "/run/muonhub")).toEqual({
      ok: true,
      dir: "/run/muonhub",
    });
  });

  it("reports a configuration that cannot be parsed instead of silently using the default", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    const r = await runtimeDirOf(bad, "/run/muonhub");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/not valid JSON/);
  });
});
