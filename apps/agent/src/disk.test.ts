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

  it("an unreadable watched drive is reported and the readable ones still guard the data", async () => {
    const free: Record<string, number> = { "/state": 900, "/mnt/c": 300 };
    const read = (x: string): Promise<number> =>
      x in free ? Promise.resolve(free[x] as number) : Promise.reject(new Error(`ENOENT ${x}`));
    const p = createStatfsProbe("/state", ["/mnt/d", "/mnt/c"], read);
    expect(await p.freeBytes()).toBe(300);
    expect(p.unreadable?.()).toEqual([{ path: "/mnt/d", error: "ENOENT /mnt/d" }]);
    free["/mnt/d"] = 50;
    expect(await p.freeBytes()).toBe(50);
    expect(p.unreadable?.()).toEqual([]);
  });

  it("an unreadable state directory still fails the probe", async () => {
    const p = createStatfsProbe("/state", ["/mnt/c"], (x) =>
      x === "/mnt/c" ? Promise.resolve(10) : Promise.reject(new Error("EIO")),
    );
    await expect(p.freeBytes()).rejects.toThrow("EIO");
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
