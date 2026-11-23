/**
 * `QnOps` over the daemon's control sockets (mode A of the CLI): the read-only GET queries go to the
 * group-readable `control.sock`, every mutating request to the owner-only `qn-control.sock`: the same interface as the in-process
 * `QuarkNetOps`, so the CLI has one code path. Long jobs are NDJSON streams (see
 * panel/control-quarknet.ts); `abort()` is a separate request so the stream can still deliver the
 * restore outcome after Ctrl-C.
 */
import { request } from "node:http";
import type { v2 } from "@muonhub/shared";
import type { QnStatus } from "../agent.js";
import type { RestoreOutcome } from "../calibration/scan.js";
import {
  QnOpsError,
  type ApplyOutcome,
  type ConsoleResult,
  type HvFinishOutcome,
  type HvFinishRequest,
  type HvMeasureOutcome,
  type HvStartRequest,
  type HvView,
  type JobHandlers,
  type QnOps,
  type ScalersResult,
  type ThresholdScanOutcome,
  type ThresholdScanRequest,
} from "../ops.js";

type StreamEvent =
  | { type: "command"; text: string }
  | { type: "point"; point: Parameters<NonNullable<JobHandlers["onPoint"]>>[0] }
  | { type: "discard"; discard: Parameters<NonNullable<JobHandlers["onDiscard"]>>[0] }
  | { type: "result"; value: unknown }
  | { type: "error"; status: number; message: string };

export class HttpQnClient implements QnOps {
  /** `readSocket`: control.sock (GET queries); `writeSocket`: qn-control.sock (default: the same). */
  constructor(
    private readonly readSocket: string,
    private readonly writeSocket: string = readSocket,
  ) {}

  private connectionError(error: NodeJS.ErrnoException, socketPath: string): Error {
    return new Error(
      error.code === "ENOENT" || error.code === "ECONNREFUSED"
        ? `cannot reach the daemon at ${socketPath} (is it running?)`
        : error.code === "EACCES"
          ? `no permission for ${socketPath}: run as the service user (sudo -u <service user> muonhub-agent quarknet ...)`
          : error.message,
    );
  }

  /** One request. `onLine` receives NDJSON lines when the answer is a stream (status 200). */
  private call(
    method: "GET" | "POST",
    path: string,
    payload: unknown,
    onEvent?: (e: StreamEvent) => void,
  ): Promise<unknown> {
    const socketPath = method === "GET" ? this.readSocket : this.writeSocket;
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const chunks: string[] = [];
          let pending = "";
          let result: unknown;
          let failure: QnOpsError | null = null;
          let gotResult = false;
          const streaming = (res.headers["content-type"] ?? "").includes("ndjson");
          res.setEncoding("utf8");
          res.on("data", (c: string) => {
            if (!streaming) {
              chunks.push(c);
              return;
            }
            pending += c;
            let nl: number;
            while ((nl = pending.indexOf("\n")) >= 0) {
              const line = pending.slice(0, nl);
              pending = pending.slice(nl + 1);
              if (line === "") continue;
              const ev = JSON.parse(line) as StreamEvent;
              if (ev.type === "result") {
                gotResult = true;
                result = ev.value;
              } else if (ev.type === "error") failure = new QnOpsError(ev.status, ev.message);
              else onEvent?.(ev);
            }
          });
          res.on("error", (e) => reject(this.connectionError(e, socketPath)));
          res.on("end", () => {
            if (streaming) {
              if (failure !== null) reject(failure);
              else if (gotResult) resolve(result);
              else reject(new Error("the daemon closed the connection before the job finished"));
              return;
            }
            const text = chunks.join("");
            if (status === 404) {
              reject(
                new QnOpsError(
                  404,
                  "the running daemon is not a QuarkNet agent (or is an older version without the QuarkNet CLI routes)",
                ),
              );
              return;
            }
            let value: unknown;
            try {
              value = text === "" ? null : JSON.parse(text);
            } catch {
              reject(
                new QnOpsError(502, `the daemon answered ${String(status)} with unreadable text`),
              );
              return;
            }
            if (status >= 200 && status < 300) resolve(value);
            else {
              const msg = (value as { error?: unknown } | null)?.error;
              reject(
                new QnOpsError(
                  status,
                  typeof msg === "string" ? msg : `the daemon answered ${String(status)}`,
                ),
              );
            }
          });
        },
      );
      req.on("error", (e: NodeJS.ErrnoException) => reject(this.connectionError(e, socketPath)));
      req.end(payload === undefined ? undefined : JSON.stringify(payload));
    });
  }

  private job<T>(path: string, payload: unknown, h: JobHandlers | undefined): Promise<T> {
    return this.call("POST", path, payload, (e) => {
      if (e.type === "command") h?.onCommand?.(e.text);
      else if (e.type === "point") h?.onPoint?.(e.point);
      else if (e.type === "discard") h?.onDiscard?.(e.discard);
    }) as Promise<T>;
  }

  status(): Promise<QnStatus> {
    return this.call("GET", "/quarknet/status", undefined) as Promise<QnStatus>;
  }
  console(line: string): Promise<ConsoleResult> {
    return this.call("POST", "/quarknet/console", { line }) as Promise<ConsoleResult>;
  }
  scalers(seconds: number, h?: JobHandlers): Promise<ScalersResult> {
    return this.job("/quarknet/scalers", { seconds }, h);
  }
  thresholdScan(o: ThresholdScanRequest, h?: JobHandlers): Promise<ThresholdScanOutcome> {
    return this.job("/quarknet/threshold", o, h);
  }
  hvStart(o: HvStartRequest): Promise<HvView> {
    return this.call("POST", "/quarknet/hv/start", o) as Promise<HvView>;
  }
  hvView(): Promise<HvView | null> {
    return this.call("GET", "/quarknet/hv", undefined) as Promise<HvView | null>;
  }
  hvMeasure(input: string, h?: JobHandlers): Promise<HvMeasureOutcome> {
    return this.job("/quarknet/hv/measure", { input }, h);
  }
  hvRemoveLast(): Promise<HvView> {
    return this.call("POST", "/quarknet/hv/remove-last", {}) as Promise<HvView>;
  }
  hvFinish(a: HvFinishRequest): Promise<HvFinishOutcome> {
    return this.call("POST", "/quarknet/hv/finish", a) as Promise<HvFinishOutcome>;
  }
  hvStop(): Promise<RestoreOutcome> {
    return this.call("POST", "/quarknet/hv/stop", {}) as Promise<RestoreOutcome>;
  }
  calibrations(): Promise<v2.Calibration[]> {
    return this.call("GET", "/quarknet/calibrations", undefined) as Promise<v2.Calibration[]>;
  }
  applyCalibration(version: number): Promise<ApplyOutcome> {
    return this.call("POST", "/quarknet/calibrations/apply", { version }) as Promise<ApplyOutcome>;
  }
  async abort(): Promise<boolean> {
    return ((await this.call("POST", "/quarknet/abort", {})) as { aborted: boolean }).aborted;
  }
}
