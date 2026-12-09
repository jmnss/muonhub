/**
 * Disk space guard (spec 0087 FR9): below the low threshold the status shows "disk low" and the
 * error is logged BEFORE writes can fail; below the hard floor acquisition stops cleanly
 * (`storageError`) instead of crash-looping, and resumes only when space is available again.
 */
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { release } from "node:os";

export interface DiskProbe {
  freeBytes(): Promise<number>;
  /** Watched drives that could not be read at the last `freeBytes` (they guard nothing then). */
  unreadable?(): readonly { path: string; error: string }[];
}

/**
 * On WSL the Linux disk is a file on the Windows drive: `statfs` there reports the virtual size (for
 * example 1 TB), not the space that is really left. This is the Windows drive to watch as well
 * (assumed to be C:, where WSL installs), or null.
 */
export function wslHostDrive(
  kernel: string = release(),
  exists: (path: string) => boolean = existsSync,
): string | null {
  return /microsoft/i.test(kernel) && exists("/mnt/c") ? "/mnt/c" : null;
}

/** The drives watched besides the state directory: the configured ones, else the guessed WSL one. */
export function drivesToWatch(
  configured: readonly string[] | undefined,
  hostDrive: string | null,
): string[] {
  if (configured !== undefined) return [...configured];
  return hostDrive === null ? [] : [hostDrive];
}

async function statfsFree(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * The free space of `dir`, or of the fullest of `alsoWatch` when that is less. A failure to read
 * `dir` fails the probe; a watched drive that cannot be read (not mounted, a typo in `disk.watch`)
 * is left out and listed by `unreadable`, so it cannot switch the guard off for the data's own disk.
 */
export function createStatfsProbe(
  dir: string,
  alsoWatch: readonly string[] = [],
  free: (dir: string) => Promise<number> = statfsFree,
): DiskProbe {
  let failed: { path: string; error: string }[] = [];
  return {
    async freeBytes() {
      const [own, others] = await Promise.all([free(dir), Promise.allSettled(alsoWatch.map(free))]);
      const values = [own];
      const now: { path: string; error: string }[] = [];
      others.forEach((o, i) => {
        if (o.status === "fulfilled") values.push(o.value);
        else
          now.push({
            path: alsoWatch[i] as string,
            error: o.reason instanceof Error ? o.reason.message : String(o.reason),
          });
      });
      failed = now;
      return Math.min(...values);
    },
    unreadable() {
      return failed;
    },
  };
}

export type DiskLevel = "ok" | "low" | "floor";

export function classifyDisk(free: number, lowBytes: number, floorBytes: number): DiskLevel {
  if (free < floorBytes) return "floor";
  if (free < lowBytes) return "low";
  return "ok";
}
