// Decoders for Tandem t:slim X2 / Mobi Bluetooth messages, as sniffed and uploaded by a pump phone.
//
// The phone strips the BLE framing (chunk headers, txId, length, CRC) and sends each complete,
// CRC-checked message as { ch, op, tx, cargo }. Layouts follow pumpX2
// (https://github.com/jwoglom/pumpX2, messages/src/main/java/com/jwoglom/pumpx2/pump/messages/);
// the class each decoder mirrors is named next to it. All multi-byte fields are little-endian.
//
// Pump timestamps are seconds since 2008-01-01 on the pump's own wall clock, which has no time
// zone: converting them to UTC needs the pump's offset (see `pumpTimeToUnix`).
//
// Pure functions only; nothing here is stored.

/** 2008-01-01T00:00:00Z in Unix seconds: the pump's epoch. */
export const PUMP_EPOCH = 1_199_145_600;

export type Channel = "status" | "history";

/** BolusDeliveryHistoryLog.BolusSource */
export const BOLUS_SOURCE = {
  quickBolus: 0,
  gui: 1,
  remote: 5,
  controlIQAuto: 7,
  bluetoothRemote: 8,
  eatingSoon: 9,
  bleWithAidRecommendation: 11,
} as const;

/** BolusDeliveryHistoryLog.BolusType bitmask. */
export const BOLUS_TYPE = { now: 1, later: 2, override: 4, correction: 8, carb: 16, eatingSoon: 32, queued: 64 } as const;

/** A Control-IQ automatic correction bolus (as opposed to one the user gave). */
export const isAutoBolus = (source: number | undefined): boolean => source === BOLUS_SOURCE.controlIQAuto;

/** Pump wall-clock seconds → Unix seconds (UTC), given the pump's offset in seconds east of UTC. */
export function pumpTimeToUnix(pumpTime: number, offset: number): number {
  return pumpTime + PUMP_EPOCH - offset;
}

/** The pump's offset from UTC implied by a TimeSinceReset reading taken at Unix time `at`. */
export function clockOffset(pumpTime: number, at: number): number {
  return pumpTime + PUMP_EPOCH - at;
}

// MARK: Bytes

export function hexToBytes(hex: string): Uint8Array | null {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const u8 = (b: Uint8Array, o: number): number => b[o]!;
const u16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const f32 = (b: Uint8Array, o: number): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getFloat32(o, true);

/** Milliunits → units, and float units rounded to the pump's 0.001 U resolution. */
const units = (milli: number): number => milli / 1000;
const roundUnits = (u: number): number => Math.round(u * 1000) / 1000;

// MARK: Bolus observations
// Several messages describe the same bolus (by pump bolus ID) at different stages; each yields an
// observation, and the account merges them.

export interface BolusObservation {
  id: number;
  /** Pump time the bolus started (request/activation), when the message carries it. */
  startedAt?: number;
  /** Pump time the bolus finished, when the message carries it. */
  completedAt?: number;
  /** Units requested. */
  requested?: number;
  /** Units delivered so far (final when `final`). */
  delivered?: number;
  /** The bolus has ended; `delivered` won't change. */
  final: boolean;
  /** BolusSource id. */
  source?: number;
  /** BolusType bitmask. */
  types?: number;
  /** From BolusRequestedMsg1: the bolus calculator's inputs. */
  carbs?: number;
  /** mg/dL entered or taken from the CGM for the calculation; absent when none. */
  bg?: number;
  /** BolusRequestedMsg1 bolus type: 0 insulin, 1 carb, 2 automatic correction, 3 remote. */
  requestType?: number;
  /** From BolusRequestedMsg3: how the bolus splits into food and correction, in units. */
  foodUnits?: number;
  correctionUnits?: number;
}

// MARK: Status characteristic

export type StatusMessage =
  /** ControlIQIOBResponse (109) or NonControlIQIOBResponse (39): IOB as the pump displays it. */
  | { kind: "iob"; units: number }
  /** CurrentBolusStatusResponse (45). `bolus` is null when no bolus is being requested or delivered. */
  | { kind: "currentBolus"; bolus: BolusObservation | null }
  /** LastBolusStatusResponse (49), LastBolusStatusV2Response (-91), LastBolusStatusV3Response (-69). */
  | { kind: "lastBolus"; bolus: BolusObservation | null }
  /** CurrentBasalStatusResponse (41), rates in U/h. */
  | { kind: "basal"; unitsPerHour: number; profileUnitsPerHour: number }
  /** InsulinStatusResponse (37): insulin left in the cartridge. */
  | { kind: "cartridge"; units: number; estimate: boolean }
  /** CurrentBatteryV1Response (53) / CurrentBatteryV2Response (-111): the percentage the pump shows (IBC);
   *  V2 also says whether it's charging. */
  | { kind: "battery"; percent: number; charging?: boolean }
  /** AlarmStatusResponse (71) / MalfunctionBitmaskStatusResponse (119): the bits that are active. */
  | { kind: "alarms"; bits: number[] }
  | { kind: "malfunctions"; bits: number[] }
  /** CgmStatusV2Response (-65). Times are pump time; `session` is null when no session is running. */
  | { kind: "cgm"; session: { startedAt: number; duration: number; remaining: number } | null }
  /** TimeSinceResetResponse (55): the pump's clock. */
  | { kind: "clock"; pumpTime: number; sinceReset: number }
  /** A known message we don't use. */
  | { kind: "ignored"; name: string }
  /** A known opcode whose cargo isn't the expected size. */
  | { kind: "invalid"; name: string }
  | { kind: "unknown" };

/** Every CURRENT_STATUS response opcode in pumpX2 (response/currentStatus), with its cargo size. */
export const STATUS_OPCODES: Record<number, { name: string; size: number }> = {
  21: { name: "LoadStatus", size: 3 },
  31: { name: "TempRateStatus", size: 16 },
  33: { name: "ApiVersion", size: 4 },
  35: { name: "CurrentEGVGuiData", size: 8 },
  37: { name: "InsulinStatus", size: 4 },
  39: { name: "NonControlIQIOB", size: 12 },
  41: { name: "CurrentBasalStatus", size: 9 },
  43: { name: "TempRate", size: 10 },
  45: { name: "CurrentBolusStatus", size: 15 },
  47: { name: "ExtendedBolusStatus", size: 18 },
  49: { name: "LastBolusStatus", size: 20 },
  51: { name: "LastBG", size: 7 },
  53: { name: "CurrentBatteryV1", size: 2 },
  55: { name: "TimeSinceReset", size: 8 },
  57: { name: "HomeScreenMirror", size: 9 },
  59: { name: "HistoryLogStatus", size: 12 },
  61: { name: "HistoryLog", size: 2 },
  63: { name: "ProfileStatus", size: 8 },
  65: { name: "IDPSettings", size: 23 },
  67: { name: "IDPSegment", size: 15 },
  69: { name: "AlertStatus", size: 8 },
  71: { name: "AlarmStatus", size: 8 },
  73: { name: "ReminderStatus", size: 8 },
  75: { name: "CGMAlertStatus", size: 8 },
  79: { name: "PumpFeaturesV1", size: 8 },
  81: { name: "CGMStatus", size: 10 },
  83: { name: "PumpSettings", size: 9 },
  85: { name: "PumpVersion", size: 48 },
  87: { name: "PumpGlobals", size: 14 },
  89: { name: "Reminders", size: 105 },
  91: { name: "CGMGlucoseAlertSettings", size: 12 },
  93: { name: "CGMRateAlertSettings", size: 6 },
  95: { name: "CGMOORAlertSettings", size: 3 },
  97: { name: "CGMHardwareInfo", size: 17 },
  99: { name: "BasalIQSettings", size: 3 },
  103: { name: "BasalIQAlertInfo", size: 4 },
  105: { name: "ControlIQInfoV1", size: 10 },
  107: { name: "ControlIQSleepSchedule", size: 24 },
  109: { name: "ControlIQIOB", size: 17 },
  111: { name: "UnknownMobiOpcode110", size: 4 },
  113: { name: "BasalIQStatus", size: 2 },
  115: { name: "BolusCalcDataSnapshot", size: 46 },
  117: { name: "GetSavedG7PairingCode", size: 2 },
  119: { name: "MalfunctionBitmaskStatus", size: 8 },
  121: { name: "HighestAam", size: 11 },
  127: { name: "CreateHistoryLog", size: 1 },
  [-123]: { name: "PumpVersionB", size: 60 },
  [-119]: { name: "BleSoftwareInfo", size: 14 },
  [-117]: { name: "BasalLimitSettings", size: 8 },
  [-115]: { name: "GlobalMaxBolusSettings", size: 4 },
  [-113]: { name: "CommonSoftwareInfo", size: 60 },
  [-111]: { name: "CurrentBatteryV2", size: 11 },
  [-109]: { name: "ActiveAamBits", size: 17 },
  [-105]: { name: "CurrentActiveIdpValues", size: 10 },
  [-95]: { name: "PumpFeaturesV2", size: 6 },
  [-91]: { name: "LastBolusStatusV2", size: 24 },
  [-89]: { name: "Localization", size: 7 },
  [-87]: { name: "BolusPermissionChangeReason", size: 5 },
  [-77]: { name: "ControlIQInfoV2", size: 19 },
  [-73]: { name: "ExtendedBolusStatusV2", size: 22 },
  [-69]: { name: "LastBolusStatusV3", size: 53 },
  [-67]: { name: "SecretMenu", size: 8 },
  [-65]: { name: "CgmStatusV2", size: 20 },
  [-63]: { name: "CurrentEgvGuiDataV2", size: 8 },
  [-59]: { name: "GetG6TransmitterHardwareInfo", size: 96 },
  [-57]: { name: "StreamDataReadiness", size: 2 },
  [-55]: { name: "CgmSupportPackageStatus", size: 2 },
  [-51]: { name: "CGMStatusC", size: 24 },
};

export function decodeStatus(op: number, c: Uint8Array): StatusMessage {
  const known = STATUS_OPCODES[op];
  if (!known) return { kind: "unknown" };
  if (c.length !== known.size) return { kind: "invalid", name: known.name };
  switch (op) {
    case 109: {
      // ControlIQIOBResponse: mudaliar u32, timeRemaining u32, mudaliarTotal u32, swan6hr u32, iobType u8.
      // getPumpDisplayedIOB: SWAN_6HR(1) → swan6hr, MUDALIAR(0) → mudaliar, unknown → the larger.
      const mudaliar = u32(c, 0);
      const swan = u32(c, 12);
      const type = u8(c, 16);
      return { kind: "iob", units: units(type === 1 ? swan : type === 0 ? mudaliar : Math.max(mudaliar, swan)) };
    }
    case 39:
      // NonControlIQIOBResponse: iob u32, timeRemaining u32, totalIOB u32.
      return { kind: "iob", units: units(u32(c, 0)) };
    case 45: {
      // CurrentBolusStatusResponse: status u8 (0 none/already delivered, 1 delivering, 2 requesting),
      // bolusId u16, 2 unknown, timestamp u32, requestedVolume u32 mU, bolusSource u8, bolusType u8.
      const status = u8(c, 0);
      const id = u16(c, 1);
      if (status === 0 || id === 0) return { kind: "currentBolus", bolus: null };
      return {
        kind: "currentBolus",
        bolus: { id, startedAt: u32(c, 5), requested: units(u32(c, 9)), final: false, source: u8(c, 13), types: u8(c, 14) },
      };
    }
    case 49:
    case -91: {
      // LastBolusStatusResponse / LastBolusStatusV2Response: status u8, bolusId u16, 2 unknown,
      // timestamp u32, deliveredVolume u32 mU, bolusStatus u8 (BolusStatus: 3 complete, 0 user-stopped, ...),
      // bolusSource u8, bolusType u8, extendedBolusDuration u32, [V2: requestedVolume u32 mU].
      const id = u16(c, 1);
      if (u8(c, 0) === 0 || id === 0) return { kind: "lastBolus", bolus: null };
      return {
        kind: "lastBolus",
        bolus: {
          id, startedAt: u32(c, 5), delivered: units(u32(c, 9)), final: true, source: u8(c, 14), types: u8(c, 15),
          ...(op === -91 ? { requested: units(u32(c, 20)) } : {}),
        },
      };
    }
    case -69: {
      // LastBolusStatusV3Response: lastBolusTypeBitmask u8 (bit0 standard present, bit1 extended present),
      // then the standard bolus: status u8 (BolusStatusC: 0 invalid, 3 stopping, 4 finished), id u16,
      // 2 unknown, timestamp u32, delivered u32 mU, endReason u8, source u8, type u8, requested u32 mU,
      // secondsSinceReset u32; then the same for the extended bolus (from 25) plus its duration.
      const pick = (base: number, present: number): BolusObservation | null => {
        const status = u8(c, base);
        const id = u16(c, base + 1);
        const startedAt = u32(c, base + 5);
        if (!(u8(c, 0) & present) || status === 0 || id === 0 || startedAt === 0) return null;
        return {
          id, startedAt, delivered: units(u32(c, base + 9)), final: status === 4,
          source: u8(c, base + 14), types: u8(c, base + 15), requested: units(u32(c, base + 16)),
        };
      };
      const standard = pick(1, 1);
      const extended = pick(25, 2);
      // Report whichever started last; the other was reported in its own time.
      const bolus = standard && extended ? (extended.startedAt! > standard.startedAt! ? extended : standard) : standard ?? extended;
      return { kind: "lastBolus", bolus };
    }
    case 41:
      // CurrentBasalStatusResponse: profileBasalRate u32 mU/h, currentBasalRate u32 mU/h, basalModifiedBitmask u8.
      return { kind: "basal", unitsPerHour: units(u32(c, 4)), profileUnitsPerHour: units(u32(c, 0)) };
    case 37:
      // InsulinStatusResponse: currentInsulinAmount u16 (whole units), isEstimate u8, insulinLowAmount u8.
      return { kind: "cartridge", units: u16(c, 0), estimate: u8(c, 2) !== 0 };
    case 53:
      // CurrentBatteryV1Response: abc u8, ibc u8 (getBatteryPercent: "charge remaining as the pump displays it").
      return { kind: "battery", percent: u8(c, 1) };
    case -111:
      // CurrentBatteryV2Response: abc u8, ibc u8, chargingStatus u8 (isCharging: == 1), 4 × u16 unknown.
      return { kind: "battery", percent: u8(c, 1), charging: u8(c, 2) === 1 };
    case 71:
      // AlarmStatusResponse: intMap u64, one bit per AlarmResponseType id.
      return { kind: "alarms", bits: setBits(c) };
    case 119:
      // MalfunctionBitmaskStatusResponse: bitmask u64.
      return { kind: "malfunctions", bits: setBits(c) };
    case -65: {
      // CgmStatusV2Response: sessionState u8 (0 stopped, 1 start pending, 2 active, 3 stop pending, 4 unknown),
      // lastCalibration u32, sensorStarted u32, transmitterBattery u8, sessionDuration u32 s,
      // sessionTimeRemaining u32 s, sensorType u8, gracePeriod u8.
      const state = u8(c, 0);
      const startedAt = u32(c, 5);
      const running = state >= 1 && state <= 3 && startedAt !== 0;
      return {
        kind: "cgm",
        session: running ? { startedAt, duration: u32(c, 10), remaining: u32(c, 14) } : null,
      };
    }
    case 55:
      // TimeSinceResetResponse: currentTime u32 (pump time), pumpTimeSinceReset u32 s.
      return { kind: "clock", pumpTime: u32(c, 0), sinceReset: u32(c, 4) };
    default:
      return { kind: "ignored", name: known.name };
  }
}

/** The indices of the set bits in an 8-byte little-endian bitmask. */
function setBits(c: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < 64; i++) if ((c[i >> 3]! >> (i & 7)) & 1) out.push(i);
  return out;
}

/** What each AlarmStatusResponse.AlarmResponseType bit means, in the user's terms. Several bits share a meaning. */
const CARTRIDGE_ERROR = { title: "Cartridge error", detail: "Replace the cartridge." };
const OCCLUSION = { title: "Occlusion", detail: "Insulin can't get through. Check your site and tubing, then resume." };
const TEMPERATURE = { title: "Temperature", detail: "The pump is too hot or cold to deliver insulin safely." };
const RESUME = { title: "Resume pump", detail: "Insulin delivery is off. Resume it soon." };
export const ALARMS: Record<number, { title: string; detail: string }> = {
  0: CARTRIDGE_ERROR, 1: CARTRIDGE_ERROR, 5: CARTRIDGE_ERROR, 6: CARTRIDGE_ERROR, 9: CARTRIDGE_ERROR,
  16: CARTRIDGE_ERROR, 20: CARTRIDGE_ERROR, 29: CARTRIDGE_ERROR, 30: CARTRIDGE_ERROR, 31: CARTRIDGE_ERROR, 34: CARTRIDGE_ERROR,
  2: OCCLUSION, 26: OCCLUSION,
  3: { title: "Pump reset", detail: "The pump restarted. Insulin on board was reset to 0." },
  7: { title: "Auto-off", detail: "The pump will stop delivering insulin because it hasn't been used." },
  8: { title: "Empty cartridge", detail: "The cartridge is out of insulin. Fill a new one." },
  10: TEMPERATURE, 11: TEMPERATURE, 15: TEMPERATURE,
  12: { title: "Battery shutdown", detail: "The battery is nearly empty and the pump will turn off. Charge it now." },
  14: { title: "Invalid date", detail: "The pump's date is invalid." },
  18: RESUME, 23: RESUME,
  21: { title: "Altitude", detail: "The pump is too high to deliver insulin safely." },
  22: { title: "Stuck button", detail: "The pump button may be stuck." },
  24: { title: "Air pressure", detail: "Air pressure is out of range for safe delivery." },
  25: { title: "Cartridge removed", detail: "Fill and load a new cartridge." },
  32: { title: "No cartridge", detail: "No cartridge is loaded." },
  33: { title: "Low power", detail: "The battery can't power insulin delivery. Charge the pump." },
  35: { title: "Motor failure", detail: "The pump can't deliver insulin." },
  36: { title: "Motor stall", detail: "The pump can't deliver insulin." },
  37: { title: "Pump reset", detail: "The pump restarted." },
};

export function alarmInfo(bit: number): { title: string; detail: string } {
  return ALARMS[bit] ?? { title: "Pump alarm", detail: `Check the pump (alarm ${bit}).` };
}

export const MALFUNCTION = { title: "Malfunction", detail: "The pump stopped delivering insulin. Check it now." };

// MARK: History characteristic

/** HistoryLogStreamResponse (opcode -127 on the history characteristic). */
export const HISTORY_STREAM_OPCODE = -127;
export const HISTORY_ENTRY_SIZE = 26;

export interface HistoryEntry {
  /** typeId: the low 12 bits of the first two bytes (HistoryLogParser.typeIdOf). */
  type: number;
  pumpTime: number;
  sequence: number;
  /** The whole 26-byte record, offsets as in pumpX2's parse(raw). */
  raw: Uint8Array;
}

/** HistoryLogStreamResponse cargo: [count u8, streamId u8, count × 26-byte entries]. Null if malformed. */
export function parseHistoryStream(c: Uint8Array): HistoryEntry[] | null {
  if (c.length < 2 || c.length !== 2 + c[0]! * HISTORY_ENTRY_SIZE) return null;
  const out: HistoryEntry[] = [];
  for (let i = 0; i < c[0]!; i++) {
    const raw = c.subarray(2 + i * HISTORY_ENTRY_SIZE, 2 + (i + 1) * HISTORY_ENTRY_SIZE);
    out.push({ type: u16(raw, 0) & 0x0fff, pumpTime: u32(raw, 2), sequence: u32(raw, 6), raw });
  }
  return out;
}

/** History log types we decode, plus the ones seen in practice that we deliberately skip. */
export const HISTORY_TYPES: Record<number, string> = {
  20: "BolusCompleted",
  33: "CartridgeFilled",
  55: "BolusActivated",
  61: "CannulaFilled",
  64: "BolusRequestedMsg1",
  66: "BolusRequestedMsg3",
  279: "BasalDelivery",
  280: "BolusDelivery",
  // Seen from a t:slim X2 with a G7, not needed here:
  81: "DailyBasal",
  219: "CgmStateChangeGx",
  227: "ControlIQCycle",
  237: "ControlIQAutomatedInsulin",
  327: "ControlIQGlucoseModel",
  399: "DexcomG7CGM",
};

/** What set the basal rate (BasalDeliveryHistoryLog.CommandedRateSource). */
export type BasalSource = "suspended" | "profile" | "temp" | "controlIQ" | "tempAndControlIQ";
const BASAL_SOURCES: BasalSource[] = ["suspended", "profile", "temp", "controlIQ", "tempAndControlIQ"];

export interface BasalObservation {
  /** Pump time of the record. */
  pumpTime: number;
  unitsPerHour: number;
  profileUnitsPerHour?: number;
  source?: BasalSource;
}

export type HistoryEvent =
  | { kind: "bolus"; bolus: BolusObservation }
  | { kind: "basal"; basal: BasalObservation }
  /** A new infusion set was primed (CannulaFilled, completed). */
  | { kind: "siteChange"; pumpTime: number; primeUnits: number }
  /** A new cartridge was filled (CartridgeFilled). */
  | { kind: "cartridgeChange"; pumpTime: number; units: number }
  | { kind: "ignored" }
  | { kind: "unknown" };

/** Unset rate fields in BasalDelivery are 0xFFFF. */
const rate = (milli: number): number | undefined => (milli === 0xffff ? undefined : units(milli));

export function decodeHistoryEntry(e: HistoryEntry): HistoryEvent {
  const r = e.raw;
  switch (e.type) {
    case 20:
      // BolusCompletedHistoryLog: completionStatus u16 (BolusStatus), bolusId u16, iob f32,
      // insulinDelivered f32, insulinRequested f32. Logged when the bolus ends, however it ends.
      return {
        kind: "bolus",
        bolus: { id: u16(r, 12), completedAt: e.pumpTime, delivered: roundUnits(f32(r, 18)), requested: roundUnits(f32(r, 22)), final: true },
      };
    case 55:
      // BolusActivatedHistoryLog: bolusId u16, selectedIob u8, 1 unused, iob f32, bolusSize f32.
      return { kind: "bolus", bolus: { id: u16(r, 10), startedAt: e.pumpTime, requested: roundUnits(f32(r, 18)), final: false } };
    case 33:
      // CartridgeFilledHistoryLog: insulinDisplay u32 (units the pump shows), insulinActual f32.
      return { kind: "cartridgeChange", pumpTime: e.pumpTime, units: u32(r, 10) };
    case 61:
      // CannulaFilledHistoryLog: primeSize f32 (units), completionStatus u32 (3 completed; 0 aborted by the
      // user, 1 alarm, 2 malfunction), infusionSetType u8. Only a completed fill means a new site.
      if (u32(r, 14) !== 3) return { kind: "ignored" };
      return { kind: "siteChange", pumpTime: e.pumpTime, primeUnits: roundUnits(f32(r, 10)) };
    case 64: {
      // BolusRequestedMsg1HistoryLog: bolusId u16, bolusType u8, correctionIncluded u8, carbAmount u16 (g),
      // bg u16 (mg/dL, 0 when none), iob f32, carbRatio u32. Logged when the bolus is requested.
      const carbs = u16(r, 14);
      const bg = u16(r, 16);
      return {
        kind: "bolus",
        bolus: {
          id: u16(r, 10), startedAt: e.pumpTime, final: false, requestType: u8(r, 12), carbs,
          ...(bg > 0 ? { bg } : {}),
        },
      };
    }
    case 66:
      // BolusRequestedMsg3HistoryLog: bolusId u16, spare u16, foodBolusSize f32, correctionBolusSize f32, total f32.
      return {
        kind: "bolus",
        bolus: { id: u16(r, 10), final: false, foodUnits: roundUnits(f32(r, 14)), correctionUnits: roundUnits(f32(r, 18)) },
      };
    case 279: {
      // BasalDeliveryHistoryLog: commandedRateSource u16, flags u16, commandedRate u16 mU/h, profileBasalRate,
      // algorithmRate, tempRate (u16 mU/h each; 0xFFFF when unset). Logged as delivery changes and every few minutes.
      const commanded = rate(u16(r, 14));
      if (commanded === undefined) return { kind: "ignored" };
      return {
        kind: "basal",
        basal: {
          pumpTime: e.pumpTime, unitsPerHour: commanded, profileUnitsPerHour: rate(u16(r, 16)),
          source: BASAL_SOURCES[u16(r, 10)],
        },
      };
    }
    case 280: {
      // BolusDeliveryHistoryLog: bolusId u16, deliveryStatus u8 (0 completed, 1 started/in progress),
      // bolusType u8, bolusSource u8, remoteId u8, requestedNow u16 mU, requestedLater u16 mU,
      // correction u16 mU, extendedDurationRequested u16, deliveredTotal u16 mU.
      const completed = u8(r, 12) === 0;
      const base = { id: u16(r, 10), types: u8(r, 13), source: u8(r, 14), requested: units(u16(r, 16) + u16(r, 18)) };
      return {
        kind: "bolus",
        bolus: completed
          ? { ...base, completedAt: e.pumpTime, delivered: units(u16(r, 24)), final: true }
          // STARTED is written at activation, and again every ~5 minutes while an extended bolus runs.
          : { ...base, ...(u16(r, 24) === 0 ? { startedAt: e.pumpTime } : { delivered: units(u16(r, 24)) }), final: false },
      };
    }
    default:
      return e.type in HISTORY_TYPES ? { kind: "ignored" } : { kind: "unknown" };
  }
}

// MARK: Qualifying events

/** QualifyingEvent bits (pumpX2 response/qualifyingEvent/QualifyingEvent.java). */
export const EVENT_BITS: Record<number, string> = {
  0: "alert", 1: "alarm", 2: "reminder", 3: "malfunction", 4: "cgmAlert", 5: "homeScreenChange",
  6: "pumpSuspend", 7: "pumpResume", 8: "timeChange", 9: "basalChange", 10: "bolusChange", 11: "iobChange",
  12: "extendedBolusChange", 13: "profileChange", 14: "bg", 15: "cgmChange", 16: "battery", 17: "basalIQ",
  18: "remainingInsulin", 19: "pumpCommunicationsSuspended", 20: "activeProfileSegmentChange",
  21: "basalIQStatus", 22: "controlIQInfo", 23: "controlIQSleep", 24: "globalPumpSettings", 25: "snoozeStatus",
  26: "pumpingStatus", 27: "pumpReset", 28: "heartbeat", 31: "bolusPermissionRevoked",
};

export function eventNames(bits: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < 32; i++) if ((bits >>> i) & 1) out.push(EVENT_BITS[i] ?? `bit${i}`);
  return out;
}
