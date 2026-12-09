/** Argument parsing of `muonhub-agent quarknet ...` (pure). */

export const QUARKNET_USAGE = [
  "usage: muonhub-agent quarknet <command> [--port <serial device>] [--config <file>] [--state-dir <dir>]",
  "  status",
  "  console [--send CMD]...",
  "  scalers [--seconds 60]",
  "  calibrate threshold --channel N --from MV --to MV --step MV [--seconds S]",
  "  calibrate hv --channel N --reference M [--seconds 120]",
  "  calibrations [--apply VERSION]",
  "  record [--minutes N]                 take data until Ctrl-C (or for N minutes)",
  "  sessions [--all]                     what has been recorded",
  "  export [--session ID]... [--since UTC] [--until UTC] [--out DIR] [--triggers] [--raw]",
  "With a running daemon the commands go through its control socket. Without one, --port opens the",
  "serial device in this process (the daemon must be stopped: it holds the port). A configuration",
  "file given with --config, or ~/.config/muonhub/agent.json, makes --port unnecessary; --port",
  "replaces its source.",
].join("\n");

export type QuarkNetCommand =
  | { cmd: "status" }
  | { cmd: "console"; send: string[] }
  | { cmd: "scalers"; seconds: number }
  | {
      cmd: "threshold";
      channel: number;
      fromMv: number;
      toMv: number;
      stepMv: number;
      seconds: number;
    }
  | { cmd: "hv"; channel: number; reference: number; seconds: number }
  | { cmd: "calibrations"; apply?: number }
  | { cmd: "record"; minutes?: number }
  | { cmd: "sessions"; all: boolean }
  | {
      cmd: "export";
      ids: string[];
      out?: string;
      since?: number;
      until?: number;
      triggers: boolean;
      raw: boolean;
    };

export interface QuarkNetArgs {
  command: QuarkNetCommand;
  port?: string;
  config?: string;
  stateDir?: string;
}

const VALUE_FLAGS = new Set([
  "--port",
  "--config",
  "--state-dir",
  "--send",
  "--seconds",
  "--channel",
  "--reference",
  "--from",
  "--to",
  "--step",
  "--apply",
  "--minutes",
  "--session",
  "--since",
  "--until",
  "--out",
]);
const SWITCHES = new Set(["--all", "--triggers", "--raw"]);

/** An ISO date or date-time; without a time zone it is UTC, like every time the agent shows. */
function parseUtc(spaced: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(spaced)) return null;
  const text = spaced.replace(" ", "T");
  const zoned = /T/.test(text) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(text) ? `${text}Z` : text;
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? null : ms;
}

export function parseQuarkNetArgs(
  args: readonly string[],
): { ok: true; value: QuarkNetArgs } | { ok: false; message: string } {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    if (SWITCHES.has(a)) {
      flags.set(a, []);
      continue;
    }
    if (!VALUE_FLAGS.has(a)) return { ok: false, message: `unknown option ${a}` };
    const v = args[i + 1];
    if (v === undefined) return { ok: false, message: `${a} needs a value` };
    flags.set(a, [...(flags.get(a) ?? []), v]);
    i++;
  }
  const one = (name: string): string | undefined => {
    const v = flags.get(name);
    return v?.[v.length - 1];
  };
  const num = (name: string): number | undefined | "bad" => {
    const v = one(name);
    if (v === undefined) return undefined;
    const n = Number(v);
    return v.trim() === "" || !Number.isFinite(n) ? "bad" : n;
  };
  const need = (name: string, fallback?: number): number | string => {
    const n = num(name);
    if (n === "bad") return `${name} must be a number`;
    if (n === undefined) return fallback ?? `${name} is required`;
    return n;
  };
  const fail = (m: string): { ok: false; message: string } => ({ ok: false, message: m });
  const common = {
    ...(one("--port") === undefined ? {} : { port: one("--port") as string }),
    ...(one("--config") === undefined ? {} : { config: one("--config") as string }),
    ...(one("--state-dir") === undefined ? {} : { stateDir: one("--state-dir") as string }),
  };
  const [sub, sub2] = positional;
  const done = (command: QuarkNetCommand): { ok: true; value: QuarkNetArgs } => ({
    ok: true,
    value: { command, ...common },
  });
  const nums = (names: [string, number?][]): number[] | string => {
    const out: number[] = [];
    for (const [n, d] of names) {
      const v = need(n, d);
      if (typeof v === "string") return v;
      out.push(v);
    }
    return out;
  };
  switch (sub) {
    case "status":
      return done({ cmd: "status" });
    case "console":
      return done({ cmd: "console", send: flags.get("--send") ?? [] });
    case "scalers": {
      const r = nums([["--seconds", 60]]);
      return typeof r === "string" ? fail(r) : done({ cmd: "scalers", seconds: r[0] as number });
    }
    case "calibrations": {
      const a = num("--apply");
      if (a === "bad" || (a !== undefined && !Number.isInteger(a))) {
        return fail("--apply needs a version number");
      }
      return done({ cmd: "calibrations", ...(a === undefined ? {} : { apply: a }) });
    }
    case "record": {
      const m = num("--minutes");
      if (m === "bad" || (m !== undefined && m <= 0)) {
        return fail("--minutes must be a number above 0");
      }
      return done({ cmd: "record", ...(m === undefined ? {} : { minutes: m }) });
    }
    case "sessions":
      return done({ cmd: "sessions", all: flags.has("--all") });
    case "export": {
      const range: { since?: number; until?: number } = {};
      for (const key of ["since", "until"] as const) {
        const text = one(`--${key}`);
        if (text === undefined) continue;
        const ms = parseUtc(text);
        if (ms === null)
          return fail(`--${key} must be a UTC date such as 2026-12-08 or 2026-12-08T14:30`);
        // A date alone in --until means up to the end of that day.
        range[key] = key === "until" && /^\d{4}-\d{2}-\d{2}$/.test(text) ? ms + 86_400_000 : ms;
      }
      const out = one("--out");
      return done({
        cmd: "export",
        ids: flags.get("--session") ?? [],
        triggers: flags.has("--triggers"),
        raw: flags.has("--raw"),
        ...range,
        ...(out === undefined ? {} : { out }),
      });
    }
    case "calibrate": {
      if (sub2 === "threshold") {
        const r = nums([["--channel"], ["--from"], ["--to"], ["--step"], ["--seconds", 10]]);
        if (typeof r === "string") return fail(r);
        const [channel, fromMv, toMv, stepMv, seconds] = r as [
          number,
          number,
          number,
          number,
          number,
        ];
        return done({ cmd: "threshold", channel, fromMv, toMv, stepMv, seconds });
      }
      if (sub2 === "hv") {
        const r = nums([["--channel"], ["--reference"], ["--seconds", 120]]);
        if (typeof r === "string") return fail(r);
        const [channel, reference, seconds] = r as [number, number, number];
        return done({ cmd: "hv", channel, reference, seconds });
      }
      return fail("calibrate needs 'threshold' or 'hv'");
    }
    default:
      return fail(sub === undefined ? "a command is required" : `unknown command '${sub}'`);
  }
}
