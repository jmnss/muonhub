import { describe, expect, it } from "vitest";
import { parseTranscript, serializeTranscript, type TranscriptEntry } from "./transcript.js";

describe("transcript JSONL", () => {
  it("round trip preserves order and text exactly", () => {
    const entries: TranscriptEntry[] = [
      { t: 1000, dir: "out", text: "WC 00 13" },
      { t: 1010, dir: "in", text: "  leading and trailing  " },
      { t: 1020, dir: "in", text: "3A1F 00FF 7C00 0000 BEEF" },
      { t: 1030, dir: "out", text: "ST 3 1" },
    ];
    const jsonl = serializeTranscript(entries);
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(jsonl.trimEnd().split("\n")).toHaveLength(4);
    expect(parseTranscript(jsonl)).toEqual(entries);
  });

  it("serializes an empty transcript to an empty string", () => {
    expect(serializeTranscript([])).toBe("");
    expect(parseTranscript("")).toEqual([]);
  });

  it("rejects a direction other than in/out", () => {
    expect(() => parseTranscript('{"t":1,"dir":"x","text":"a"}\n')).toThrow();
  });

  it("rejects text containing CR or LF", () => {
    expect(() => parseTranscript('{"t":1,"dir":"in","text":"a\\rb"}\n')).toThrow();
    expect(() => parseTranscript('{"t":1,"dir":"in","text":"a\\nb"}\n')).toThrow();
    expect(() => parseTranscript('{"t":1,"dir":"out","text":"a\\n"}\n')).toThrow();
  });

  it("rejects blank lines in the middle and invalid JSON, reporting the line number", () => {
    expect(() =>
      parseTranscript('{"t":1,"dir":"in","text":"a"}\n\n{"t":2,"dir":"in","text":"b"}\n'),
    ).toThrow(/line 2/);
    expect(() => parseTranscript("not json\n")).toThrow(/line 1/);
  });
});
