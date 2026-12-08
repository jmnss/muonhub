import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockState } from "./lock.js";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("lockState", () => {
  it("refuses a second holder of the same state directory until the first releases it", async () => {
    dir = mkdtempSync(join(tmpdir(), "mhl-"));
    const release = await lockState(dir);
    await expect(lockState(dir)).rejects.toThrow(/already (recording|using)/);
    release();
    (await lockState(dir))();
  });
});
