/** Raw export of a QuarkNet session (spec 0093 FR3, CA6). */
import { RAW_FLAG_OUTGOING } from "../store/types.js";
import type { LocalStore } from "../store/types.js";

/**
 * The lines the DAQ sent in a session, exactly as received: outgoing lines (commands) excluded, in
 * storage order, each followed by `\r\n` (the board's terminator, see SERIAL-FORMATS §6). A line
 * whose bytes were not valid UTF-8 is exported through its stored text (lossy), as in the raw layer.
 */
export function exportSessionRaw(store: LocalStore, sessionId: string): string {
  const rows = store.rawLinesBetween(0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  let out = "";
  for (const r of rows) {
    if (r.sessionId !== sessionId || (r.flags & RAW_FLAG_OUTGOING) !== 0) continue;
    out += r.text + "\r\n";
  }
  return out;
}
