/**
 * Transcript of a serial conversation (spec 0093 FR0): JSONL, one framed line per entry.
 * `in` entries are lines received (without terminator), `out` entries are commands sent
 * (without terminator). Later tasks load recorded fixtures only through `parseTranscript`.
 */
import { z } from "zod";

const TranscriptEntrySchema = z.object({
  /** Epoch milliseconds when the line was framed (in) or written (out). */
  t: z.number().finite(),
  dir: z.enum(["in", "out"]),
  text: z.string().refine((s) => !/[\r\n]/.test(s), "text must not contain CR or LF"),
});

export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>;

export function parseTranscript(jsonl: string): TranscriptEntry[] {
  const lines = jsonl.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`transcript line ${String(index + 1)}: not valid JSON`);
    }
    const parsed = TranscriptEntrySchema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`transcript line ${String(index + 1)}: ${parsed.error.message}`);
    }
    return parsed.data;
  });
}

export function serializeTranscript(entries: readonly TranscriptEntry[]): string {
  return entries.map((e) => JSON.stringify({ t: e.t, dir: e.dir, text: e.text }) + "\n").join("");
}
