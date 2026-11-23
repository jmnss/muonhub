import { describe, expect, it } from "vitest";
import { parseQuarkNetArgs } from "./args.js";

const ok = (a: string[]) => {
  const r = parseQuarkNetArgs(a);
  if (!r.ok) throw new Error(r.message);
  return r.value;
};

describe("parseQuarkNetArgs", () => {
  it("parses each command with its defaults", () => {
    expect(ok(["status"]).command).toEqual({ cmd: "status" });
    expect(ok(["scalers"]).command).toEqual({ cmd: "scalers", seconds: 60 });
    expect(ok(["console", "--send", "DS", "--send", "TL"]).command).toEqual({
      cmd: "console",
      send: ["DS", "TL"],
    });
    expect(
      ok([
        "calibrate",
        "threshold",
        "--channel",
        "0",
        "--from",
        "100",
        "--to",
        "500",
        "--step",
        "50",
      ]).command,
    ).toEqual({ cmd: "threshold", channel: 0, fromMv: 100, toMv: 500, stepMv: 50, seconds: 10 });
    expect(ok(["calibrate", "hv", "--channel", "1", "--reference", "0"]).command).toEqual({
      cmd: "hv",
      channel: 1,
      reference: 0,
      seconds: 120,
    });
    expect(ok(["calibrations", "--apply", "3"]).command).toEqual({ cmd: "calibrations", apply: 3 });
  });

  it("keeps --port, --config and --state-dir", () => {
    const v = ok(["status", "--port", "/dev/ttyUSB0", "--config", "/c.json", "--state-dir", "/s"]);
    expect(v).toMatchObject({ port: "/dev/ttyUSB0", config: "/c.json", stateDir: "/s" });
  });

  it("explains what is missing or wrong", () => {
    for (const bad of [
      [],
      ["frob"],
      ["calibrate"],
      ["calibrate", "hv", "--channel", "1"],
      ["scalers", "--seconds", "abc"],
      ["status", "--nope", "1"],
      ["scalers", "--seconds"],
      ["calibrations", "--apply", "1.5"],
    ]) {
      const r = parseQuarkNetArgs(bad);
      expect(r.ok, bad.join(" ")).toBe(false);
      if (!r.ok) expect(r.message.length).toBeGreaterThan(5);
    }
  });
});
