import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVirtualQuarkNet, type VirtualQuarkNet } from "@muonhub/simulator";
import { QuarkNetCommandError, QuarkNetController, QuarkNetTimeoutError } from "./controller.js";
import type { QnLine, QnResponse } from "./responses.js";

interface Rig {
  board: VirtualQuarkNet;
  controller: QuarkNetController;
  unsolicited: QnLine[];
  errors: { error: Error; command: string }[];
  outgoing: { text: string; origin: string }[];
  writes: string[];
  /** Advances simulated and fake-timer time together, pumping board output into the controller. */
  advance(ms: number): Promise<void>;
}

function rig(o: { silent?: boolean; timeoutMs?: number } = {}): Rig {
  let now = 1_700_000_000_000;
  const board = createVirtualQuarkNet({ seed: 7, nowMs: () => now });
  board.drainLines();
  const writes: string[] = [];
  const unsolicited: QnLine[] = [];
  const errors: { error: Error; command: string }[] = [];
  const outgoing: { text: string; origin: string }[] = [];
  const pump = (): void => {
    for (const l of board.drainLines()) controller.feed(l);
  };
  const controller = new QuarkNetController({
    write: async (text) => {
      writes.push(text);
      if (!o.silent) await board.write(text);
      pump();
    },
    onOutgoing: (text, origin) => outgoing.push({ text, origin }),
    onUnsolicited: (l) => unsolicited.push(l),
    onError: (error, command) => errors.push({ error, command }),
    now: () => now,
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
  });
  return {
    board,
    controller,
    unsolicited,
    errors,
    outgoing,
    writes,
    advance: async (ms) => {
      for (let t = 0; t < ms; t += 10) {
        now += 10;
        pump();
        await vi.advanceTimersByTimeAsync(10);
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("QuarkNetController", () => {
  it("send(DS) resolves a scalers response and consumes the echo", async () => {
    const r = rig();
    await r.advance(30_000);
    r.unsolicited.length = 0;
    const p = r.controller.send("DS");
    await r.advance(50);
    const res = await p;
    expect(res?.type).toBe("scalers");
    expect(r.writes).toEqual(["DS\r"]);
    expect(r.unsolicited.filter((l) => l.kind === "echo")).toHaveLength(0);
    expect(r.controller.busy).toBe(false);
  });

  it("with CE on, a DS reply interleaved with events resolves and every event is delivered", async () => {
    const r = rig();
    const ce = r.controller.send("CE");
    await r.advance(400);
    expect(await ce).toBeNull();
    await r.advance(20_000);
    const before = r.unsolicited.filter((l) => l.kind === "event").length;
    expect(before).toBeGreaterThan(0);
    const p = r.controller.send("DS");
    await r.advance(100);
    const res = (await p) as QnResponse;
    expect(res.type).toBe("scalers");
    await r.advance(10_000);
    const events = r.unsolicited.filter((l) => l.kind === "event").length;
    expect(events).toBeGreaterThan(before);
    expect(
      r.unsolicited.some(
        (l) =>
          l.kind === "response" &&
          l.response.type === "scalers" &&
          l.response.cpldTime !== undefined,
      ),
    ).toBe(false);
  });

  it("an event line arriving during a pending command is delivered untouched", async () => {
    const r = rig({ silent: true });
    const p = r.controller.send("DS");
    p.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1);
    const ev = "00000001 80 00 00 00 00 00 00 00 00000000 000000.000 010100 V 00 0 +0000";
    r.controller.feed("DS");
    r.controller.feed(ev);
    r.controller.feed("DS S0=00000001 S1=00000002 S2=00000003 S3=00000004 S4=00000005 S5=00000006");
    expect((await p)?.type).toBe("scalers");
    // The line between the echo and the reply is not swallowed: exactly one unsolicited line.
    expect(r.unsolicited).toHaveLength(1);
  });

  it("periodic unlabelled DS and ST pass through while a DS command is pending", async () => {
    const r = rig({ silent: true });
    const p = r.controller.send("DS");
    await vi.advanceTimersByTimeAsync(1);
    r.controller.feed("DS");
    r.controller.feed("DS 00000001 00000002 00000003 00000004 00000005");
    expect(r.controller.busy).toBe(true);
    expect(r.unsolicited).toHaveLength(1);
    r.controller.feed("DS S0=00000001 S1=00000002 S2=00000003 S3=00000004 S4=00000005 S5=00000006");
    expect((await p)?.type).toBe("scalers");
  });

  it("timeout rejects, reports via onError, and the next queued command still runs", async () => {
    const r = rig({ silent: true, timeoutMs: 1000 });
    const a = r.controller.send("DS");
    const b = r.controller.send("TH");
    const aResult = a.then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(1000);
    const err = await aResult;
    expect(err).toBeInstanceOf(QuarkNetTimeoutError);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]?.command).toBe("DS");
    expect(r.writes).toEqual(["DS\r", "TH\r"]);
    const bResult = b.then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await bResult).toBeInstanceOf(QuarkNetTimeoutError);
    expect(r.controller.busy).toBe(false);
  });

  it("two concurrent sends are written in order, never interleaved", async () => {
    const r = rig({ silent: true });
    const a = r.controller.send("DS");
    const b = r.controller.send("TH");
    await vi.advanceTimersByTimeAsync(100);
    expect(r.writes).toEqual(["DS\r"]);
    r.controller.feed("DS");
    r.controller.feed("DS S0=00000001 S1=00000002 S2=00000003 S3=00000004 S4=00000005 S5=00000006");
    expect((await a)?.type).toBe("scalers");
    await vi.advanceTimersByTimeAsync(0);
    expect(r.writes).toEqual(["DS\r", "TH\r"]);
    r.controller.feed("TH");
    r.controller.feed("TH TH=23.9");
    expect((await b)?.type).toBe("thermometer");
  });

  it("onOutgoing is called once per command with its origin", async () => {
    const r = rig();
    const a = r.controller.send("DS", "manual");
    const b = r.controller.send("TH");
    await r.advance(800);
    await Promise.all([a, b]);
    expect(r.outgoing).toEqual([
      { text: "DS", origin: "manual" },
      { text: "TH", origin: "agent" },
    ]);
  });

  it("Syntax Err? rejects with QuarkNetCommandError carrying the command", async () => {
    const r = rig();
    const p = r.controller.send("ZZ").then(
      () => null,
      (e: unknown) => e,
    );
    await r.advance(100);
    const err = await p;
    expect(err).toBeInstanceOf(QuarkNetCommandError);
    expect((err as QuarkNetCommandError).command).toBe("ZZ");
    expect(r.errors[0]?.command).toBe("ZZ");
  });

  it("multi-line DG resolves via the idle end", async () => {
    const r = rig();
    const p = r.controller.send("DG");
    await r.advance(100);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await r.advance(400);
    const res = await p;
    expect(res?.type).toBe("text");
    if (res?.type === "text") {
      expect(res.command).toBe("DG");
      expect(res.lines.length).toBeGreaterThan(1);
    }
  });

  it("V1 resolves as text", async () => {
    const r = rig();
    const p = r.controller.send("V1");
    await r.advance(500);
    const res = await p;
    expect(res?.type).toBe("text");
  });

  it("no-reply commands resolve null after the settle", async () => {
    const r = rig();
    const p = r.controller.send("TL 4 300");
    await r.advance(400);
    expect(await p).toBeNull();
  });

  it("a write failure rejects, reports, and moves on", async () => {
    const errors: string[] = [];
    let n = 0;
    const c = new QuarkNetController({
      write: () => (n++ === 0 ? Promise.reject(new Error("port gone")) : Promise.resolve()),
      onOutgoing: () => undefined,
      onUnsolicited: () => undefined,
      onError: (e) => errors.push(e.message),
      now: () => 0,
      timeoutMs: 500,
    });
    const a = c.send("DS").then(
      () => null,
      (e: unknown) => e,
    );
    const b = c.send("TH").then(
      () => null,
      (e: unknown) => e,
    );
    expect(((await a) as Error).message).toBe("port gone");
    await vi.advanceTimersByTimeAsync(500);
    expect(await b).toBeInstanceOf(QuarkNetTimeoutError);
    expect(errors).toHaveLength(2);
  });
});

describe("QuarkNetController write failures", () => {
  const make = (o: {
    write: (text: string) => Promise<void>;
    onOutgoing?: (text: string) => void;
    onWriteFailed?: (text: string, origin: string, error: Error) => void;
  }): { controller: QuarkNetController; errors: string[] } => {
    const errors: string[] = [];
    const controller = new QuarkNetController({
      write: o.write,
      onOutgoing: (text) => o.onOutgoing?.(text),
      onUnsolicited: () => undefined,
      onError: (error) => errors.push(error.message),
      ...(o.onWriteFailed === undefined ? {} : { onWriteFailed: o.onWriteFailed }),
      now: () => 0,
      timeoutMs: 100,
    });
    return { controller, errors };
  };

  it("a failed write is reported through onWriteFailed (the command was recorded as outgoing first)", async () => {
    const failed: Array<{ text: string; origin: string; message: string }> = [];
    const outgoing: string[] = [];
    const { controller } = make({
      write: () => Promise.reject(new Error("EIO")),
      onOutgoing: (t) => outgoing.push(t),
      onWriteFailed: (text, origin, error) => failed.push({ text, origin, message: error.message }),
    });
    await expect(controller.send("DS", "manual")).rejects.toThrow("EIO");
    expect(outgoing).toEqual(["DS"]);
    expect(failed).toEqual([{ text: "DS", origin: "manual", message: "EIO" }]);
  });

  it("when the outgoing record cannot be stored the command is not written and the queue moves on", async () => {
    const writes: string[] = [];
    let n = 0;
    const { controller, errors } = make({
      write: (t) => {
        writes.push(t);
        return Promise.resolve();
      },
      onOutgoing: () => {
        if (n++ === 0) throw new Error("raw store failed");
      },
    });
    const first = controller.send("DS");
    const second = controller.send("TH");
    await expect(first).rejects.toThrow("raw store failed");
    expect(writes).toEqual(["TH\r"]);
    expect(errors).toContain("raw store failed");
    void second.catch(() => undefined);
  });
});
