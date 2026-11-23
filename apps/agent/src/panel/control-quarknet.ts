/**
 * The QuarkNet routes of the control socket (spec 0093 FR4, FR4b): what `muonhub-agent quarknet ...`
 * uses when a daemon is running. Local Unix sockets only (see control.ts), so these routes need no
 * token, and no browser can reach them (no TCP, hence no CSRF or DNS rebinding). The three GET
 * queries (status, hv, calibrations) are served on the group-readable `control.sock`; every
 * mutating route only on the owner-only (0600) `qn-control.sock` (scope "all"). The panel does NOT get these routes in this step: its
 * console stays behind `maintenanceMode` (Task 11b).
 *
 * Bodies are JSON, at most 8 KiB, validated with zod. Long jobs (`scalers`, `threshold`,
 * `hv/measure`) answer with NDJSON: `{"type":"command"|"point"|"discard",...}` lines as they happen
 * and a final `{"type":"result","value":...}` or `{"type":"error","status":N,"message":...}`. An
 * input error found before anything was measured is an ordinary JSON `{error}` with status 400.
 * Closing the connection, or `POST /quarknet/abort`, aborts the running job.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { QnOpsError, type JobHandlers, type QnOps } from "../quarknet/ops.js";

const MAX_BODY = 8192;

const Channel = z.number().int();
const Schemas = {
  console: z.strictObject({ line: z.string() }),
  scalers: z.strictObject({ seconds: z.number() }),
  threshold: z.strictObject({
    channel: Channel,
    fromMv: z.number(),
    toMv: z.number(),
    stepMv: z.number(),
    seconds: z.number(),
  }),
  hvStart: z.strictObject({ channel: Channel, referenceChannel: Channel, seconds: z.number() }),
  hvMeasure: z.strictObject({ input: z.string() }),
  hvFinish: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("accept") }),
    z.strictObject({ action: z.literal("override"), volts: z.string() }),
    z.strictObject({ action: z.literal("discard") }),
  ]),
  apply: z.strictObject({ version: z.number().int().positive() }),
};

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new QnOpsError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new QnOpsError(400, "the request body is not valid JSON"));
      }
    });
    req.on("error", (e) => reject(e));
  });
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readBody(req));
  if (!parsed.success) {
    throw new QnOpsError(
      400,
      `invalid request: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

const toError = (e: unknown): QnOpsError =>
  e instanceof QnOpsError ? e : new QnOpsError(500, e instanceof Error ? e.message : String(e));

/** The read-only queries: the only QuarkNet routes of the group-readable control socket. */
const READ_ONLY_ROUTES: ReadonlySet<string> = new Set([
  "GET /quarknet/status",
  "GET /quarknet/hv",
  "GET /quarknet/calibrations",
]);

/**
 * Handles one request; false when the path is not a route of this scope (the caller answers 404).
 * `read`: only the read-only queries; `all`: every route (the owner-only socket).
 */
export function handleQuarkNetRoute(
  ops: QnOps,
  req: IncomingMessage,
  res: ServerResponse,
  scope: "read" | "all",
): boolean {
  const path = (req.url ?? "").split("?")[0] ?? "";
  if (!path.startsWith("/quarknet/")) return false;
  const route = `${req.method ?? ""} ${path}`;
  if (scope === "read" && !READ_ONLY_ROUTES.has(route)) return false;

  const reply = <T>(status: number, fn: () => Promise<T>): void => {
    fn().then(
      (v) => json(res, status, v),
      (e: unknown) => {
        const err = toError(e);
        json(res, err.status, { error: err.message });
      },
    );
  };

  const stream = <T>(run: (h: JobHandlers) => Promise<T>): void => {
    let started = false;
    const send = (obj: unknown): void => {
      try {
        if (!started) {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          });
          started = true;
        }
        res.write(JSON.stringify(obj) + "\n");
      } catch {
        /* the client went away: the job is aborted by the close handler */
      }
    };
    res.on("close", () => {
      if (!res.writableEnded) void ops.abort();
    });
    run({
      onCommand: (text) => send({ type: "command", text }),
      onPoint: (point) => send({ type: "point", point }),
      onDiscard: (discard) => send({ type: "discard", discard }),
    }).then(
      (value) => {
        send({ type: "result", value });
        res.end();
      },
      (e: unknown) => {
        const err = toError(e);
        if (!started) json(res, err.status, { error: err.message });
        else {
          send({ type: "error", status: err.status, message: err.message });
          res.end();
        }
      },
    );
  };

  const withBody = <T>(schema: z.ZodType<T>, go: (b: T) => void): void => {
    body(req, schema).then(go, (e: unknown) => {
      const err = toError(e);
      json(res, err.status, { error: err.message });
    });
  };

  switch (route) {
    case "GET /quarknet/status":
      reply(200, () => ops.status());
      return true;
    case "POST /quarknet/console":
      withBody(Schemas.console, (b) => reply(200, () => ops.console(b.line)));
      return true;
    case "POST /quarknet/scalers":
      withBody(Schemas.scalers, (b) => stream((h) => ops.scalers(b.seconds, h)));
      return true;
    case "POST /quarknet/threshold":
      withBody(Schemas.threshold, (b) => stream((h) => ops.thresholdScan(b, h)));
      return true;
    case "POST /quarknet/abort":
      reply(200, async () => ({ aborted: await ops.abort() }));
      return true;
    case "POST /quarknet/hv/start":
      withBody(Schemas.hvStart, (b) => reply(200, () => ops.hvStart(b)));
      return true;
    case "GET /quarknet/hv":
      reply(200, () => ops.hvView());
      return true;
    case "POST /quarknet/hv/measure":
      withBody(Schemas.hvMeasure, (b) => stream((h) => ops.hvMeasure(b.input, h)));
      return true;
    case "POST /quarknet/hv/remove-last":
      reply(200, () => ops.hvRemoveLast());
      return true;
    case "POST /quarknet/hv/finish":
      withBody(Schemas.hvFinish, (b) => reply(200, () => ops.hvFinish(b)));
      return true;
    case "POST /quarknet/hv/stop":
      reply(200, () => ops.hvStop());
      return true;
    case "GET /quarknet/calibrations":
      reply(200, () => ops.calibrations());
      return true;
    case "POST /quarknet/calibrations/apply":
      withBody(Schemas.apply, (b) => reply(200, () => ops.applyCalibration(b.version)));
      return true;
    default:
      return false;
  }
}
