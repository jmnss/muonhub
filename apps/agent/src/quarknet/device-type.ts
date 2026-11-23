/**
 * The QuarkNet CRMD 6000 device-type definition (spec 0093 FR6). A typed local constant: the
 * shared `v2.DeviceType` contract is mirrored by the Firestore rules and is deliberately not
 * changed here, so this type is NOT in `v2.BUILTIN_DEVICE_TYPES`. Moving it into the shared
 * catalogue belongs to the cloud spec.
 *
 * `unverified: false` means docs/science/SERIAL-FORMATS.md section 6 confirms the field on the
 * LEOPARD board (firmware "Qnet2.5 Vers 1.12", capture of 2026-11-23). No geometry default is
 * invented: area and thickness are entered per device.
 */
import { QUARKNET_DEVICE_TYPE_ID } from "../config.js";

export interface QnFieldDefinition {
  /** Event-line word number(s), 1-based. */
  words: string;
  name: string;
  unit: string | null;
  description: string;
  /** True when the capture has not confirmed the field. */
  unverified: boolean;
}

export interface QnDeviceType {
  id: typeof QUARKNET_DEVICE_TYPE_ID;
  version: number;
  name: string;
  channels: 4;
  transport: {
    kind: "serial";
    baud: 115200;
    /** Commands end with CR only; CR LF breaks every command after the first. */
    commandTerminator: "\r";
    /** Lines from the board end with CR LF. */
    lineTerminator: "\r\n";
  };
  /** Time sources of an event: the GPS words and the CPLD counter (25 MHz, measured from 1PPS). */
  timeSources: readonly ["gps", "cpld"];
  fields: readonly QnFieldDefinition[];
}

export const QUARKNET_6000: QnDeviceType = {
  id: QUARKNET_DEVICE_TYPE_ID,
  version: 1,
  name: "QuarkNet CRMD 6000 DAQ",
  channels: 4,
  transport: { kind: "serial", baud: 115200, commandTerminator: "\r", lineTerminator: "\r\n" },
  timeSources: ["gps", "cpld"],
  fields: [
    {
      words: "1",
      name: "triggerTicks",
      unit: "tick",
      description: "CPLD count at the trigger (32-bit, 25 MHz)",
      unverified: false,
    },
    {
      words: "2-9",
      name: "edges",
      unit: "TMC bin",
      description:
        "RE0 FE0 .. RE3 FE3: bit 7 new trigger, bit 5 valid edge, bits 4-0 TMC fine time (1.25 ns)",
      unverified: false,
    },
    {
      words: "10",
      name: "ppsTicks",
      unit: "tick",
      description: "CPLD count at the latest 1PPS",
      unverified: false,
    },
    {
      words: "11",
      name: "gpsTime",
      unit: "HHMMSS.mmm",
      description: "GPS UTC time of day",
      unverified: false,
    },
    { words: "12", name: "gpsDate", unit: "ddmmyy", description: "GPS date", unverified: false },
    {
      words: "13",
      name: "gpsValid",
      unit: null,
      description: "A valid fix, V no fix",
      unverified: false,
    },
    {
      words: "14",
      name: "satellites",
      unit: null,
      description: "Satellites in view",
      unverified: false,
    },
    {
      words: "15",
      name: "status",
      unit: null,
      description: "DAQ status flags: 0x2 trigger FIFO full, 0x8 1PPS outside 25 MHz +-50 ns",
      unverified: false,
    },
    {
      words: "16",
      name: "ppsDelayMs",
      unit: "ms",
      description: "1PPS to GPS delay, signed",
      unverified: false,
    },
    {
      words: "ST",
      name: "pressureMbar",
      unit: "mbar",
      description: "Barometer reading; the LEOPARD board looks uncalibrated (985 mbar at 2446 m)",
      unverified: true,
    },
    {
      words: "ST",
      name: "gpsTemperatureC",
      unit: "degC",
      description: "Temperature field of the status line (GpsDegC)",
      unverified: true,
    },
  ],
};
