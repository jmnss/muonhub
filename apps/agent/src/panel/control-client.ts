/** Client side of the control socket (`muonhub-agent status`). */
import { lstatSync } from "node:fs";
import { request } from "node:http";

export function fetchControlStatus(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path: "/status.json", method: "GET", timeout: 5000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`the daemon answered ${String(res.statusCode)}`));
            return;
          }
          try {
            resolve(JSON.stringify(JSON.parse(Buffer.concat(chunks).toString("utf8")), null, 2));
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("the daemon did not answer in time")));
    req.on("error", (error: NodeJS.ErrnoException) =>
      reject(
        new Error(
          error.code === "ENOENT" || error.code === "ECONNREFUSED"
            ? `cannot reach the daemon at ${socketPath} (is it running? are you in group muonhub or root?)`
            : error.code === "EACCES"
              ? `no permission for ${socketPath}: run with sudo or add yourself to group muonhub`
              : error.message,
        ),
      ),
    );
    req.end();
  });
}

/** Does a daemon answer on its control socket? `denied`: the socket exists but we may not use it. */
export function probeControlSocket(socketPath: string): Promise<"answers" | "absent" | "denied"> {
  // Only a missing file is absent. Any other stat error (EACCES: a directory we may not search)
  // means something is there that we may not use, so the CLI must not open the port.
  try {
    lstatSync(socketPath);
  } catch (error) {
    return Promise.resolve(
      (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "denied",
    );
  }
  return new Promise((resolve) => {
    const req = request(
      { socketPath, path: "/status.json", method: "GET", timeout: 2000 },
      (res) => {
        res.resume();
        resolve("answers");
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error: NodeJS.ErrnoException) =>
      // A path longer than a Unix socket allows fails with EINVAL/ENAMETOOLONG: nothing listens.
      resolve(
        error.code === "ENOENT" ||
          error.code === "ECONNREFUSED" ||
          error.code === "EINVAL" ||
          error.code === "ENAMETOOLONG"
          ? "absent"
          : "denied",
      ),
    );
    req.end();
  });
}
