import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createStatfsProbe, wslHostDrive, drivesToWatch } from "./disk.js";

describe("wslHostDrive", () => {
  it("is the Windows drive that holds the WSL virtual disk, only on WSL", () => {
    expect(wslHostDrive("6.18.58.1-microsoft-standard-WSL2", () => true)).toBe("/mnt/c");
    expect(wslHostDrive("6.18.58.1-microsoft-standard-WSL2", () => false)).toBeNull();
    expect(wslHostDrive("6.12.0-amd64", () => true)).toBeNull();
  });
});

describe("createStatfsProbe", () => {
  it("reports the smallest free space of the directories that hold the data", async () => {
    const d = mkdtempSync(join(tmpdir(), "mhd-"));
    const free: Record<string, number> = { [d]: 900, "/host": 22 };
    const p = createStatfsProbe(d, ["/host"], (x) => Promise.resolve(free[x] as number));
    expect(await p.freeBytes()).toBe(22);
    rmSync(d, { recursive: true });
  });
});

describe("drivesToWatch", () => {
  it("the configured drives replace the guessed one (a WSL distribution moved to D:)", () => {
    expect(drivesToWatch(undefined, "/mnt/c")).toEqual(["/mnt/c"]);
    expect(drivesToWatch(["/mnt/d"], "/mnt/c")).toEqual(["/mnt/d"]);
    expect(drivesToWatch([], "/mnt/c")).toEqual([]);
    expect(drivesToWatch(undefined, null)).toEqual([]);
  });
});
