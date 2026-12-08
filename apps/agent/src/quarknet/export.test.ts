import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTranscript } from "../capture/transcript.js";
import { createSqliteStore, openNodeSqlite } from "../store/sqlite.js";
import { RAW_FLAG_MANUAL, RAW_FLAG_OUTGOING } from "../store/types.js";
import type { RawLineRow } from "../store/types.js";
import { rawSessionText } from "./archive.js";

const FIXTURE = new URL(
  "../../test-data/quarknet/2026-11-23-leopard-events-3min.jsonl",
  import.meta.url,
);

const row = (text: string, sessionId: string | null, flags = 0, hostTs = 1): RawLineRow => ({
  deviceId: "dev",
  sessionId,
  hostTs,
  monotonicNs: "1",
  text,
  byteLength: text.length + 2,
  flags,
});

const open = async () => {
  const db = await openNodeSqlite(":memory:");
  return {
    store: createSqliteStore(db),
    text: (id: string) => [...rawSessionText(db, { id, startedAt: 0, endedAt: null })].join(""),
  };
};

describe("rawSessionText", () => {
  it("flag bits are distinct", () => {
    expect(RAW_FLAG_OUTGOING).toBe(8);
    expect(RAW_FLAG_MANUAL).toBe(16);
  });

  it("returns incoming lines only, in order, CRLF joined with a trailing CRLF", async () => {
    const { store, text } = await open();
    store.appendRawLines([
      row("CE", "s1", RAW_FLAG_OUTGOING),
      row("a", "s1"),
      row("DS", "s1", RAW_FLAG_OUTGOING | RAW_FLAG_MANUAL),
      row("b", "s1"),
      row("other", "s2"),
      row("c", "s1"),
    ]);
    expect(text("s1")).toBe("a\r\nb\r\nc\r\n");
    expect(text("none")).toBe("");
  });

  it("round-trips the LEOPARD event capture byte for byte", async () => {
    const entries = parseTranscript(readFileSync(FIXTURE, "utf8"));
    const { store, text } = await open();
    store.appendRawLines(
      entries.map((e) => row(e.text, "s1", e.dir === "out" ? RAW_FLAG_OUTGOING : 0, e.t)),
    );
    const incoming = entries.filter((e) => e.dir === "in");
    expect(incoming.length).toBeGreaterThan(10);
    expect(text("s1")).toBe(incoming.map((e) => e.text + "\r\n").join(""));
  });
});
