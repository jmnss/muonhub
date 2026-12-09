/**
 * Agent configuration (spec 0087 FR1, FR2, FR9, FR15, FR19). Validated with zod; unknown keys are
 * rejected so a typo never silently falls back to a default.
 *
 * Two layers: the administrator's file (`/etc/muonhub/agent.json`, read-only for the service) and
 * the stream binding written by the setup wizard into the state directory (`binding.json`).
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { v2 } from "@muonhub/shared";
import { classifyCommand, validateConsoleLine } from "./quarknet/commands.js";

const Port = z.number().int().min(1).max(65535);

export const SourceConfigSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("serial"),
    /** Stable path, e.g. `/dev/serial/by-id/usb-Arduino_...` (never `/dev/ttyACM0`). */
    path: z.string().min(1).max(512),
    /** Baud rate; default comes from the device type (v5 reads at 9600). */
    baud: z.number().int().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("virtual"),
    /** Name of a simulator preset (spec 0086). */
    preset: z.string().min(1).max(64).default("disruptions"),
    seed: z.number().int().optional(),
    /** Simulated seconds per wall-clock second; omitted = as fast as possible. */
    speed: z.number().positive().optional(),
  }),
]);

export const FirebaseConfigSchema = z.strictObject({
  apiKey: z.string().min(1),
  projectId: z.string().min(1),
  databaseURL: z.string().min(1),
  authDomain: z.string().optional(),
  appId: z.string().optional(),
  emulators: z
    .strictObject({
      auth: z.string().optional(),
      firestore: z.strictObject({ host: z.string(), port: Port }).optional(),
      database: z.strictObject({ host: z.string(), port: Port }).optional(),
    })
    .optional(),
});

/**
 * v5 site origins allowed to open the compatibility bridge (spec 0087 FR19). `"null"` (file:// pages
 * and sandboxed frames, which any web page can produce) is deliberately NOT here: an administrator
 * who needs it adds it explicitly to `bridge.allowedOrigins`.
 */
export const DEFAULT_BRIDGE_ORIGINS: readonly string[] = [
  "https://munhub-lab.web.app",
  "https://munhub-1.web.app",
  "https://munhub-1.firebaseapp.com",
];

/** Device-type id of the QuarkNet CRMD 6000 (a local constant, not in `v2.BUILTIN_DEVICE_TYPES`). */
export const QUARKNET_DEVICE_TYPE_ID = "quarknet-6000";

const ThresholdMv = z.number().int().min(0).max(4095);

/**
 * QuarkNet CRMD 6000 settings (spec 0093), read only when `deviceType` is `quarknet-6000`.
 * Everything is optional: a field left out is taken from the board's own read-back at session
 * start (origin `default`), never invented. Example for the LEOPARD station (channels 0 and 1
 * connected, 2-fold coincidence; the board powers up with channels 0, 1, 2 enabled, `C0=17`):
 *
 *     "deviceType": "quarknet-6000",
 *     "source": { "kind": "serial", "path": "/dev/serial/by-id/usb-Silicon_Labs_CP2102_...-port0" },
 *     "quarknet": { "activeChannels": [0, 1], "fold": 2, "thresholdsMv": { "0": 650, "1": 925 } }
 *
 * `fold` 2 with channels 0 and 1 is sent as `WC 00 13`. `gateTicks` counts the 10 ns register
 * units (10 = 100 ns). `startupQueries` replaces the read-only queries sent after `CD`.
 */
/**
 * Where and how the detector measures (written into every export): the cutoff rigidity depends on the
 * place and on the directions the telescope accepts. Every field is optional; what is known is given.
 */
export const QuarkNetSiteSchema = z.strictObject({
  name: z.string().max(200).optional(),
  latitudeDeg: z.number().min(-90).max(90).optional(),
  longitudeDeg: z.number().min(-180).max(360).optional(),
  altitudeM: z.number().min(-500).max(9000).optional(),
  /** Direction of the telescope axis: 0 is vertical. */
  axisZenithDeg: z.number().min(0).max(180).optional(),
  axisAzimuthDeg: z.number().min(0).max(360).optional(),
  paddleAreaCm2: z.number().positive().optional(),
  /** Distance between the paddles. */
  separationCm: z.number().nonnegative().optional(),
  /** Material above or between the paddles (lead, concrete, roof...). */
  absorber: z.string().max(500).optional(),
  notes: z.string().max(2000).optional(),
});
export type QuarkNetSite = z.infer<typeof QuarkNetSiteSchema>;

export const QuarkNetConfigSchema = z
  .strictObject({
    site: QuarkNetSiteSchema.optional(),
    activeChannels: z.array(z.number().int().min(0).max(3)).min(1).max(4).optional(),
    fold: z.number().int().min(1).max(4).optional(),
    gateTicks: z.number().int().min(1).max(0xffff).optional(),
    thresholdsMv: z
      .strictObject({
        "0": ThresholdMv.optional(),
        "1": ThresholdMv.optional(),
        "2": ThresholdMv.optional(),
        "3": ThresholdMv.optional(),
      })
      .optional(),
    /** `ST 3 <n>`: a status and scaler line every n minutes (never off: it is also the liveness signal). */
    statusIntervalMin: z.number().int().min(1).max(1440).default(1),
    /** Shows the free-form command console in the local panel (the CLI console is always there). */
    maintenanceMode: z.boolean().default(false),
    /** Read-only queries sent after `CD` at every session start and end. */
    startupQueries: z
      .array(
        z
          .string()
          .refine(
            (q) => validateConsoleLine(q).ok && classifyCommand(q) === "query",
            "must be a read-only query such as DG, DC, TL",
          ),
      )
      .max(32)
      .optional(),
  })
  .superRefine((q, ctx) => {
    const ch = q.activeChannels;
    if (ch !== undefined && new Set(ch).size !== ch.length) {
      ctx.addIssue({ code: "custom", path: ["activeChannels"], message: "duplicate channel" });
    }
    if (ch !== undefined && q.fold !== undefined && q.fold > ch.length) {
      ctx.addIssue({
        code: "custom",
        path: ["fold"],
        message: "fold cannot exceed the number of active channels",
      });
    }
  });
export type QuarkNetConfig = z.infer<typeof QuarkNetConfigSchema>;

export const AgentConfigSchema = z.strictObject({
  stateDir: z.string().min(1).default("/var/lib/muonhub"),
  runtimeDir: z.string().min(1).default("/run/muonhub"),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /** Built-in device type id (`cosmicwatch-v2`, `cosmicwatch-v3x`, `munra`) or `quarknet-6000`. */
  deviceType: z.string().min(1).default("munra"),
  source: SourceConfigSchema,
  /** Silence window in seconds before "device silent" (default 120, derived from the rate). */
  silenceWindowSec: z.number().int().min(5).max(3600).default(120),
  /** Optional identity set by the administrator; otherwise `binding.json` from the wizard. */
  binding: z
    .strictObject({
      streamId: v2.StreamIdSchema,
      stationId: v2.StationIdSchema,
      deviceId: v2.IdSchema,
    })
    .optional(),
  firebase: FirebaseConfigSchema.optional(),
  /** QuarkNet CRMD 6000 settings (only with `deviceType: "quarknet-6000"`). */
  quarknet: QuarkNetConfigSchema.optional(),
  panel: z
    .strictObject({ enabled: z.boolean().default(true), port: Port.default(8787) })
    .prefault({}),
  bridge: z
    .strictObject({
      enabled: z.boolean().default(false),
      port: Port.default(8765),
      allowedOrigins: z.array(z.string()).default([...DEFAULT_BRIDGE_ORIGINS]),
    })
    .prefault({}),
  mirror: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
  disk: z
    .strictObject({
      lowBytes: z.number().int().positive().default(2_000_000_000),
      floorBytes: z.number().int().positive().default(200_000_000),
      /**
       * Other mount points whose free space also counts (QuarkNet agent). Default under WSL:
       * `/mnt/c`, where the Linux disk file usually lives; give `/mnt/d` if it was moved there.
       */
      watch: z.array(z.string().min(1).max(4096)).max(8).optional(),
    })
    .prefault({}),
  storage: z
    .strictObject({ driver: z.enum(["node:sqlite", "better-sqlite3"]).default("node:sqlite") })
    .prefault({}),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type SourceConfig = z.infer<typeof SourceConfigSchema>;

export function parseConfig(raw: unknown): AgentConfig {
  const parsed = AgentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`invalid agent configuration: ${detail}`);
  }
  if (parsed.data.disk.floorBytes >= parsed.data.disk.lowBytes) {
    throw new Error("invalid agent configuration: disk.floorBytes must be below disk.lowBytes");
  }
  if (parsed.data.quarknet !== undefined && parsed.data.deviceType !== QUARKNET_DEVICE_TYPE_ID) {
    throw new Error(
      `invalid agent configuration: "quarknet" settings need deviceType "${QUARKNET_DEVICE_TYPE_ID}"`,
    );
  }
  return parsed.data;
}

export async function loadConfig(path: string): Promise<AgentConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read configuration ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`configuration ${path} is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
  return parseConfig(json);
}

export const BindingSchema = z.strictObject({
  streamId: v2.StreamIdSchema,
  stationId: v2.StationIdSchema,
  deviceId: v2.IdSchema,
  deviceTypeId: z.string().min(1).optional(),
});
export type Binding = z.infer<typeof BindingSchema>;

export const DEFAULT_CONFIG_PATH = "/etc/muonhub/agent.json";
