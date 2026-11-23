import { describe, expect, it } from "vitest";
import { chooseMode } from "./select.js";

describe("chooseMode", () => {
  it("uses the daemon whenever its control socket answers (even with --port)", () => {
    expect(chooseMode({ probe: "answers" })).toEqual({ mode: "daemon" });
    expect(chooseMode({ probe: "answers", port: "/dev/ttyUSB0" })).toEqual({ mode: "daemon" });
  });

  it("goes standalone on the given port when no daemon answers", () => {
    expect(chooseMode({ probe: "absent", port: "/dev/ttyUSB0" })).toEqual({
      mode: "standalone",
      port: "/dev/ttyUSB0",
    });
  });

  it("is a clear error without a daemon and without --port", () => {
    const r = chooseMode({ probe: "absent" });
    expect(r.mode).toBe("error");
    if (r.mode === "error") expect(r.message).toMatch(/--port/);
  });

  it("never falls back to opening the port when the socket exists but is not accessible", () => {
    const r = chooseMode({ probe: "denied", port: "/dev/ttyUSB0" });
    expect(r.mode).toBe("error");
    if (r.mode === "error") expect(r.message).toMatch(/permission|sudo|group/);
  });

  it("a mutating command needs qn-control.sock: denied there is an error pointing at the service user", () => {
    const r = chooseMode({
      probe: "answers",
      writeProbe: "denied",
      needsWrite: true,
      port: "/dev/ttyUSB0",
    });
    expect(r.mode).toBe("error");
    if (r.mode === "error") expect(r.message).toMatch(/sudo -u/);
  });

  it("a mutating command uses the daemon when qn-control.sock answers; a read-only one needs only control.sock", () => {
    expect(chooseMode({ probe: "answers", writeProbe: "answers", needsWrite: true })).toEqual({
      mode: "daemon",
    });
    expect(chooseMode({ probe: "answers", writeProbe: "denied", needsWrite: false })).toEqual({
      mode: "daemon",
    });
  });

  it("never opens the port when control.sock answers but qn-control.sock is absent", () => {
    const r = chooseMode({
      probe: "answers",
      writeProbe: "absent",
      needsWrite: true,
      port: "/dev/ttyUSB0",
    });
    expect(r.mode).toBe("error");
  });
});
