import { describe, expect, it } from "vitest";
import {
  clockOffset, decodeHistoryEntry, decodeStatus, eventNames, hexToBytes, parseHistoryStream, pumpTimeToUnix, PUMP_EPOCH,
  type HistoryEntry,
} from "../src/pump";
import {
  alarmSignature, emptyState, ingest, noDelivery, parseUpload, view, type Upload, type UploadMessage,
} from "../src/pumpstate";

// Cargo test vectors come from pumpX2's own tests (messages/src/test/.../response), with the
// framing (opcode, txId, length, CRC) stripped, or are synthetic. None are from a real capture.

const bytes = (hex: string) => hexToBytes(hex)!;
const status = (op: number, hex: string) => decodeStatus(op, bytes(hex));
const le = (n: number, size: number) => {
  let s = "";
  for (let i = 0; i < size; i++) s += ((n >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
  return s;
};
const f32 = (x: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, x, true);
  return [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
};
const entry = (hex: string): HistoryEntry => parseHistoryStream(bytes(`0100${hex}`))![0]!;

// pumpX2 history fixtures.
const DELIVERY_AUTO_COMPLETED = "1801db6d961a87cd0200140400090714e9030000e9030000e903"; // bolus 1044, Control-IQ, 1.001 U
const DELIVERY_GUI_COMPLETED = "1801e219981a97da0200270400090127d2000000d2000000d200"; // bolus 1063, GUI, 0.21 U
const DELIVERY_GUI_STARTED = "18019618981a71da020026040109012698030000980300000000"; // bolus 1062, started
const ACTIVATED_2903 = "37103d772323f2c60900570b000042ec9e3f9a99193e00000000";
const COMPLETED_2903 = "141041772323fac609000300570b751fb23f9a99193e9a99193e";
const BASAL_CONTROL_IQ = "1711fddd9d22247d070003000000e803e803e803ffff00000000"; // 1 U/h, set by Control-IQ
const REQUESTED_AUTO = "4000a162951a87c602000c04020100000000f5c8084000000000"; // bolus 1036, automatic correction
const REQUESTED_SPLIT = "4200214e951a8ac5020008040000b81e554000000000b81e5540"; // bolus 1032, 3.33 U food
const CANNULA_FILLED = "3d10c5469b225d6207009a99993e030000000000000000000000"; // 0.3 U prime, completed
const CARTRIDGE_FILLED = "2100fb59951a35c60200b400000076a339430000000000000000"; // 180 U
const COMPLETED_STOPPED = "14009e23851b126e00000000b629713dba3e713dba3e5c8f423f"; // bolus 10678, 0.36375 of 0.76 U

describe("pump status decoders", () => {
  it("picks the IOB the pump displays (ControlIQIOBResponse)", () => {
    // Control-IQ off: iobType MUDALIAR (0) → mudaliar 192 mU (swan 161).
    expect(status(109, "c00000007c380000f1000000a100000000")).toEqual({ kind: "iob", units: 0.192 });
    // Control-IQ on: iobType SWAN_6HR (1) → swan 154 mU (mudaliar 184).
    expect(status(109, "b80000008c370000f10000009a00000001")).toEqual({ kind: "iob", units: 0.154 });
    // Unknown type: the larger of the two.
    expect(status(109, `${le(500, 4)}${le(0, 4)}${le(0, 4)}${le(700, 4)}02`)).toEqual({ kind: "iob", units: 0.7 });
    expect(status(109, "00000000000000000000000000000000")).toEqual({ kind: "invalid", name: "ControlIQIOB" });
  });

  it("decodes the current bolus (CurrentBolusStatusResponse)", () => {
    expect(status(45, "000000000000000000000000000000")).toEqual({ kind: "currentBolus", bolus: null });
    const delivering = `01${le(10918, 2)}0000${le(500_000_000, 4)}${le(2500, 4)}0709`;
    expect(status(45, delivering)).toEqual({
      kind: "currentBolus",
      bolus: { id: 10918, startedAt: 500_000_000, requested: 2.5, final: false, source: 7, types: 9 },
    });
  });

  it("decodes the last bolus (LastBolusStatusV2Response, V3)", () => {
    expect(status(-91, "01a80c0000b453551b0e1a0000030101000000000e1a0000")).toEqual({
      kind: "lastBolus",
      bolus: { id: 3240, startedAt: 458576820, delivered: 6.67, requested: 6.67, final: true, source: 1, types: 1 },
    });
    expect(status(-91, "000000000000000000000000000000000000000000000000")).toEqual({ kind: "lastBolus", bolus: null });
    // pumpX2's V3 fixture: nothing present.
    expect(status(-69, "000000000000000000000000000000000000000000ffffffff0000000000000000000000000000000000000000ffffffff00000000"))
      .toEqual({ kind: "lastBolus", bolus: null });
    // Standard bolus present (bit 0) with the given BolusStatusC; no extended bolus.
    const v3 = (st: string) =>
      `01${st}${le(77, 2)}0000${le(500_000_000, 4)}${le(1200, 4)}000709${le(1500, 4)}${le(100, 4)}${"00".repeat(28)}`;
    expect(v3("04")).toHaveLength(106);
    expect(status(-69, v3("04"))).toEqual({
      kind: "lastBolus",
      bolus: { id: 77, startedAt: 500_000_000, delivered: 1.2, requested: 1.5, final: true, source: 7, types: 9 },
    });
    expect((status(-69, v3("03")) as { bolus: { final: boolean } }).bolus.final).toBe(false);
  });

  it("decodes active alarms and malfunctions (AlarmStatusResponse, MalfunctionBitmaskStatusResponse)", () => {
    expect(status(71, "0000000000000000")).toEqual({ kind: "alarms", bits: [] });
    // OCCLUSION_ALARM (2) and OCCLUSION_ALARM2 (26), EMPTY_CARTRIDGE_ALARM (8), bit 63.
    expect(status(71, "0401000400000080")).toEqual({ kind: "alarms", bits: [2, 8, 26, 63] });
    expect(status(119, "2000000000000000")).toEqual({ kind: "malfunctions", bits: [5] });
    expect(status(71, "04")).toEqual({ kind: "invalid", name: "AlarmStatus" });
  });

  it("decodes basal, cartridge, battery and clock", () => {
    expect(status(41, "200300000000000001")).toEqual({ kind: "basal", unitsPerHour: 0, profileUnitsPerHour: 0.8 });
    expect(status(37, "00000023")).toEqual({ kind: "cartridge", units: 0, estimate: false });
    expect(status(37, `${le(142, 2)}0123`)).toEqual({ kind: "cartridge", units: 142, estimate: true });
    // "V2.5 API: pump displays battery at 10%": abc 27, ibc 10.
    expect(status(-111, "1b0a000000000000000000")).toEqual({ kind: "battery", percent: 10, charging: false });
    // CurrentBatteryV2Response.isCharging: chargingStatus == 1.
    expect(status(-111, "1b0a010000000000000000")).toEqual({ kind: "battery", percent: 10, charging: true });
    expect(status(53, "6464")).toEqual({ kind: "battery", percent: 100 });
    expect(status(55, "f988a31a69290000")).toEqual({ kind: "clock", pumpTime: 446925049, sinceReset: 10601 });
  });

  it("decodes the CGM session (CgmStatusV2Response)", () => {
    expect(status(-65, "0000000000000000000000000000000000000300")).toEqual({ kind: "cgm", session: null });
    const active = `02${le(0, 4)}${le(500_000_000, 4)}03${le(10.5 * 86400, 4)}${le(86400, 4)}0300`;
    expect(status(-65, active)).toEqual({ kind: "cgm", session: { startedAt: 500_000_000, duration: 907200, remaining: 86400 } });
  });

  it("tells ignored opcodes from unknown ones", () => {
    expect(status(35, "c87c131c7b0001ff")).toEqual({ kind: "ignored", name: "CurrentEGVGuiData" });
    expect(status(75, "0000000000000000")).toEqual({ kind: "ignored", name: "CGMAlertStatus" });
    expect(status(-3, "00")).toEqual({ kind: "unknown" });
  });

  it("converts pump time to UTC", () => {
    // TimeSinceReset fixture: pump clock 446925049 = 2022-02-28 17:50:49 on the pump's wall clock.
    expect(PUMP_EPOCH).toBe(Date.UTC(2008, 0, 1) / 1000);
    expect(new Date((446925049 + PUMP_EPOCH) * 1000).toISOString()).toBe("2022-02-28T17:50:49.000Z");
    // Received at 22:50:52 UTC: the pump runs at UTC−5 (and 3 s behind, which the offset absorbs).
    const at = Date.UTC(2022, 1, 28, 22, 50, 52) / 1000;
    const offset = clockOffset(446925049, at);
    expect(offset).toBe(-5 * 3600 - 3);
    expect(pumpTimeToUnix(446925049, offset)).toBe(at);
  });

  it("names qualifying events", () => {
    expect(eventNames(1024 | 2048)).toEqual(["bolusChange", "iobChange"]);
    expect(eventNames(0)).toEqual([]);
  });
});

describe("pump history", () => {
  it("parses a history stream", () => {
    const entries = parseHistoryStream(bytes(`0207${DELIVERY_AUTO_COMPLETED}${ACTIVATED_2903}`))!;
    expect(entries.map((e) => [e.type, e.pumpTime, e.sequence])).toEqual([[280, 446066139, 183687], [55, 589526845, 640754]]);
    expect(parseHistoryStream(bytes(`0307${DELIVERY_AUTO_COMPLETED}`))).toBeNull();
  });

  it("decodes bolus history (BolusDelivery, BolusActivated, BolusCompleted)", () => {
    expect(decodeHistoryEntry(entry(DELIVERY_AUTO_COMPLETED))).toEqual({
      kind: "bolus",
      bolus: { id: 1044, types: 9, source: 7, requested: 1.001, completedAt: 446066139, delivered: 1.001, final: true },
    });
    expect(decodeHistoryEntry(entry(DELIVERY_GUI_COMPLETED))).toMatchObject({ bolus: { id: 1063, source: 1, delivered: 0.21 } });
    expect(decodeHistoryEntry(entry(DELIVERY_GUI_STARTED))).toEqual({
      kind: "bolus",
      bolus: { id: 1062, types: 9, source: 1, requested: 0.92, startedAt: 446175382, final: false },
    });
    expect(decodeHistoryEntry(entry(ACTIVATED_2903))).toEqual({
      kind: "bolus", bolus: { id: 2903, startedAt: 589526845, requested: 0.15, final: false },
    });
    expect(decodeHistoryEntry(entry(COMPLETED_2903))).toEqual({
      kind: "bolus", bolus: { id: 2903, completedAt: 589526849, delivered: 0.15, requested: 0.15, final: true },
    });
    expect(decodeHistoryEntry(entry(COMPLETED_STOPPED))).toMatchObject({ bolus: { id: 10678, delivered: 0.364, requested: 0.76 } });
    expect(decodeHistoryEntry(entry(REQUESTED_AUTO))).toEqual({
      kind: "bolus", bolus: { id: 1036, startedAt: 445997729, final: false, requestType: 2, carbs: 0 },
    });
    expect(decodeHistoryEntry(entry(REQUESTED_SPLIT))).toEqual({
      kind: "bolus", bolus: { id: 1032, final: false, foodUnits: 3.33, correctionUnits: 0 },
    });
    // Types seen in practice that we skip, and ones pumpX2 doesn't know.
    expect(decodeHistoryEntry({ ...entry(ACTIVATED_2903), type: 237 })).toEqual({ kind: "ignored" });
    expect(decodeHistoryEntry({ ...entry(ACTIVATED_2903), type: 430 })).toEqual({ kind: "unknown" });
  });
});

const NO_INPUTS = { carbs: null, bg: null, foodUnits: null, correctionUnits: null };

describe("basal history", () => {
  it("decodes the delivered rate and what set it (BasalDelivery)", () => {
    expect(decodeHistoryEntry(entry(BASAL_CONTROL_IQ))).toEqual({
      kind: "basal", basal: { pumpTime: 580771325, unitsPerHour: 1, profileUnitsPerHour: 1, source: "controlIQ" },
    });
    // Suspended: the rate is 0 and the unset fields are 0xFFFF.
    const suspended = `1701${le(1, 4)}${le(2, 4)}0000000000000000ffffffff00000000`;
    expect(decodeHistoryEntry(entry(suspended))).toMatchObject({ basal: { unitsPerHour: 0, profileUnitsPerHour: 0, source: "suspended" } });
  });
});

describe("site and cartridge history", () => {
  it("decodes completed cannula fills and cartridge fills", () => {
    expect(decodeHistoryEntry(entry(CANNULA_FILLED))).toEqual({ kind: "siteChange", pumpTime: 580601541, primeUnits: 0.3 });
    expect(decodeHistoryEntry(entry(CARTRIDGE_FILLED))).toMatchObject({ kind: "cartridgeChange", units: 180 });
    // A fill the user aborted isn't a new site.
    const aborted = CANNULA_FILLED.slice(0, 28) + "00000000" + CANNULA_FILLED.slice(36);
    expect(decodeHistoryEntry(entry(aborted))).toEqual({ kind: "ignored" });
  });
});

describe("account pump state", () => {
  const NOW = 1_800_000_000;
  // The pump runs at UTC−5, a few seconds behind the phone.
  const OFFSET = -5 * 3600 - 4;
  const pump = (unix: number) => unix + OFFSET - PUMP_EPOCH;
  const msg = (op: number, cargo: string, at: number, tx = 1, ch: "status" | "history" = "status"): UploadMessage =>
    ({ ch, op, tx, cargo, at });
  const clock = (at: number) => msg(55, `${le(pump(at), 4)}${le(1000, 4)}`, at, 9);
  const currentBolus = (st: number, id: number, startedAt: number, milli: number, source: number) =>
    `${le(st, 1)}${le(id, 2)}0000${le(pump(startedAt), 4)}${le(milli, 4)}${le(source, 1)}01`;
  const completed = (id: number, completedAt: number, delivered: number) =>
    `1400${le(pump(completedAt), 4)}${le(1, 4)}0300${le(id, 2)}${f32(1)}${f32(delivered)}${f32(delivered)}`;
  const delivery = (id: number, completedAt: number, source: number, milli: number) =>
    `1801${le(pump(completedAt), 4)}${le(2, 4)}${le(id, 2)}0009${le(source, 1)}00${le(milli, 2)}0000${le(milli, 2)}0000${le(milli, 2)}`;
  const stream = (...entries: string[]) => `${le(entries.length, 1)}00${entries.join("")}`;
  const upload = (messages: UploadMessage[], extra: Partial<Upload> = {}): Upload => ({ utcOffset: -5 * 3600, messages, events: [], ...extra });

  it("is unavailable until something is uploaded", () => {
    expect(view(undefined, NOW)).toEqual({
      available: false, updatedAt: null, iob: null, boluses: [], currentBolus: null,
      basal: null, cartridge: null, battery: null, alarms: [], noDelivery: null, cgmSession: null, basalHistory: [],
      siteChange: null, cartridgeChange: null,
    });
    expect(view(emptyState(), NOW).available).toBe(false);
  });

  it("builds a snapshot in UTC from the pump clock", () => {
    const st = emptyState();
    const t = NOW - 60;
    const accepted = ingest(st, [], upload([
      msg(109, `${le(0, 4)}${le(0, 4)}${le(0, 4)}${le(6292, 4)}01`, t, 2),
      msg(41, `${le(1000, 4)}${le(1250, 4)}00`, t, 3),
      msg(37, `${le(120, 2)}0023`, t, 4),
      msg(-111, "4b4b000000000000000000", t, 5),
      msg(-65, `02${le(0, 4)}${le(pump(t - 86400), 4)}03${le(864000, 4)}${le(777600, 4)}0300`, t, 6),
      clock(t), // after the others in the batch, but still used for them
    ]), NOW);
    expect(accepted).toBe(6);
    expect(st.clock).toEqual({ offset: OFFSET, source: "pump", at: t });
    expect(view(st, NOW)).toEqual({
      available: true, updatedAt: t,
      iob: { units: 6.292, at: t }, boluses: [], currentBolus: null,
      basal: { unitsPerHour: 1.25, profileUnitsPerHour: 1, source: null, at: t }, cartridge: { units: 120, at: t },
      battery: { percent: 75, charging: false, at: t }, alarms: [], noDelivery: null,
      cgmSession: { startedAt: t - 86400, endsAt: t - 86400 + 864000 },
      basalHistory: [{ at: t, unitsPerHour: 1.25, profileUnitsPerHour: 1, source: null }],
      siteChange: null, cartridgeChange: null,
    });
  });

  it("falls back to the phone's zone until the pump clock is seen", () => {
    const st = emptyState();
    ingest(st, [], upload([msg(45, currentBolus(1, 5, NOW - 30, 2000, 8), NOW - 20)]), NOW);
    expect(st.clock).toEqual({ offset: -5 * 3600, source: "phone", at: NOW });
    // The zone alone can't account for the pump running 4 s slow.
    expect(view(st, NOW).currentBolus).toEqual({ id: 5, units: 2, at: NOW - 30 - 4, auto: false, ...NO_INPUTS });
  });

  it("tracks alarms from when they start until they clear", () => {
    const st = emptyState();
    const alarms = (hex: string, at: number) => msg(71, hex, at);
    const before = alarmSignature(st);
    ingest(st, [], upload([alarms("0400000000000000", NOW - 600)]), NOW);
    const occlusion = { id: "alarm:2", title: "Occlusion", since: NOW - 600 };
    expect(view(st, NOW).alarms).toMatchObject([occlusion]);
    expect(alarmSignature(st)).not.toBe(before);
    // Still active, now with an empty cartridge too: the occlusion keeps its start.
    ingest(st, [], upload([alarms("0401000000000000", NOW - 60)]), NOW);
    expect(view(st, NOW).alarms).toMatchObject([occlusion, { id: "alarm:8", title: "Empty cartridge", since: NOW - 60 }]);
    // A late, older status doesn't bring back what's newer.
    ingest(st, [], upload([alarms("0000000000000000", NOW - 300)]), NOW);
    expect(view(st, NOW).alarms).toHaveLength(2);
    ingest(st, [], upload([alarms("0000000000000000", NOW - 30), msg(119, "0100000000000000", NOW - 30)]), NOW);
    expect(view(st, NOW).alarms).toMatchObject([{ id: "malfunction:0", title: "Malfunction", since: NOW - 30 }]);
  });

  it("reports charging", () => {
    const st = emptyState();
    ingest(st, [], upload([msg(-111, "4b4b010000000000000000", NOW - 30)]), NOW);
    expect(view(st, NOW).battery).toEqual({ percent: 75, charging: true, at: NOW - 30 });
    // Stored before charging was tracked.
    st.battery = { value: 60, at: NOW - 10 };
    expect(view(st, NOW).battery).toEqual({ percent: 60, charging: null, at: NOW - 10 });
  });

  it("knows since when no insulin has been delivered", () => {
    const st = emptyState();
    const basal = (milli: number, at: number) => msg(41, `${le(1000, 4)}${le(milli, 4)}00`, at);
    ingest(st, [], upload([basal(800, NOW - 7200), basal(0, NOW - 3600), basal(0, NOW - 1800), basal(0, NOW - 60)]), NOW);
    expect(view(st, NOW).noDelivery).toEqual({ since: NOW - 3600, suspended: false });
    // A bolus since then counts as insulin.
    ingest(st, [], upload([clock(NOW - 600), msg(-127, stream(delivery(7, NOW - 900, 1, 500)), NOW - 600, 2, "history")]), NOW);
    expect(noDelivery(st)?.since).toBe(NOW - 900);
    ingest(st, [], upload([basal(600, NOW - 30)]), NOW);
    expect(view(st, NOW).noDelivery).toBeNull();
  });

  it("keeps the newest value when uploads arrive out of order", () => {
    const st = emptyState();
    const iob = (milli: number, at: number) => msg(39, `${le(milli, 4)}${le(0, 4)}${le(0, 4)}`, at);
    ingest(st, [], upload([iob(3000, NOW - 10)]), NOW);
    ingest(st, [], upload([iob(1000, NOW - 300)]), NOW);
    expect(view(st, NOW).iob).toEqual({ units: 3, at: NOW - 10 });
  });

  it("ignores exact duplicates", () => {
    const st = emptyState();
    const seen: string[] = [];
    const batch = upload([clock(NOW - 5), msg(35, "c87c131c7b0001ff", NOW - 5, 2)]);
    expect(ingest(st, seen, batch, NOW)).toBe(2);
    expect(ingest(st, seen, batch, NOW)).toBe(0);
    // Same opcode and time but different cargo is a different message.
    expect(ingest(st, seen, upload([msg(35, "c87c131c7c0001ff", NOW - 5, 2)]), NOW)).toBe(1);
  });

  it("merges a bolus reported by status and history into one, and tracks it while it runs", () => {
    const st = emptyState();
    const seen: string[] = [];
    const start = NOW - 600;
    ingest(st, seen, upload([clock(start), msg(45, currentBolus(1, 42, start, 3000, 8), start + 2)]), NOW);
    expect(view(st, start + 30).currentBolus).toEqual({ id: 42, units: 3, at: start, auto: false, ...NO_INPUTS });
    expect(view(st, start + 30).boluses).toEqual([]);

    // Completion shows up from history (twice: BolusCompleted and BolusDelivery) and LastBolusStatusV2.
    const v2 = `01${le(42, 2)}0000${le(pump(start), 4)}${le(2950, 4)}030801${le(0, 4)}${le(3000, 4)}`;
    ingest(st, seen, upload([
      msg(45, "000000000000000000000000000000", start + 120, 3),
      msg(-91, v2, start + 121, 4),
      msg(-127, stream(completed(42, start + 100, 2.95), delivery(42, start + 100, 8, 2950)), start + 200, 5, "history"),
    ]), NOW);
    const v = view(st, NOW);
    expect(v.currentBolus).toBeNull();
    expect(v.boluses).toEqual([{ id: 42, units: 2.95, at: start, auto: false, ...NO_INPUTS }]);
  });

  it("backfills 24 hours of boluses from history, newest first, marking Control-IQ boluses", () => {
    const st = emptyState();
    ingest(st, [], upload([
      clock(NOW - 10),
      msg(-127, stream(
        completed(1, NOW - 30 * 3600, 5), // too old
        delivery(2, NOW - 5 * 3600, 7, 350),
        completed(3, NOW - 3600, 4.5),
        delivery(3, NOW - 3600, 1, 4500),
        completed(4, NOW - 1800, 0), // cancelled before any insulin went in
      ), NOW - 5, 6, "history"),
    ]), NOW);
    expect(view(st, NOW).boluses).toEqual([
      { id: 3, units: 4.5, at: NOW - 3600, auto: false, ...NO_INPUTS },
      { id: 2, units: 0.35, at: NOW - 5 * 3600, auto: true, ...NO_INPUTS },
    ]);
    expect(Object.keys(st.boluses)).not.toContain("1");
  });

  it("attaches the bolus calculator's inputs, and marks Control-IQ's corrections as automatic", () => {
    const st = emptyState();
    const requested = (id: number, at: number, type: number, carbs: number, bg: number) =>
      `4000${le(pump(at), 4)}${le(3, 4)}${le(id, 2)}${le(type, 1)}01${le(carbs, 2)}${le(bg, 2)}${f32(1.2)}${le(10000, 4)}`;
    const split = (id: number, at: number, food: number, correction: number) =>
      `4200${le(pump(at), 4)}${le(4, 4)}${le(id, 2)}0000${f32(food)}${f32(correction)}${f32(food + correction)}`;
    ingest(st, [], upload([
      clock(NOW - 10),
      msg(-127, stream(
        requested(20, NOW - 3600, 1, 45, 182), split(20, NOW - 3600, 4.5, 0.75), delivery(20, NOW - 3590, 1, 5250),
        requested(21, NOW - 600, 2, 0, 0), delivery(21, NOW - 590, 8, 400),
      ), NOW - 5, 7, "history"),
    ]), NOW);
    expect(view(st, NOW).boluses).toEqual([
      { id: 21, units: 0.4, at: NOW - 600, auto: true, ...NO_INPUTS },
      { id: 20, units: 5.25, at: NOW - 3600, auto: false, carbs: 45, bg: 182, foodUnits: 4.5, correctionUnits: 0.75 },
    ]);
  });

  it("takes the basal rate from history when it's newer than the status reply", () => {
    const st = emptyState();
    const basal = (at: number, source: number, milli: number) =>
      `1701${le(pump(at), 4)}${le(5, 4)}${le(source, 2)}0000${le(milli, 2)}${le(1000, 2)}${le(milli, 2)}ffff00000000`;
    ingest(st, [], upload([
      clock(NOW - 600),
      msg(41, `${le(1000, 4)}${le(1000, 4)}00`, NOW - 600, 3),
      msg(-127, stream(basal(NOW - 300, 3, 1600)), NOW - 290, 8, "history"),
    ]), NOW);
    expect(view(st, NOW).basal).toEqual({ unitsPerHour: 1.6, profileUnitsPerHour: 1, source: "controlIQ", at: NOW - 300 });
    // An older record doesn't replace it.
    ingest(st, [], upload([msg(-127, stream(basal(NOW - 900, 1, 1000)), NOW - 280, 9, "history")]), NOW);
    expect(view(st, NOW).basal?.unitsPerHour).toBe(1.6);
    // But it goes into the history, in time order.
    expect(view(st, NOW).basalHistory.map((b) => [b.at, b.unitsPerHour, b.source])).toEqual([
      [NOW - 900, 1, "profile"], [NOW - 600, 1, null], [NOW - 300, 1.6, "controlIQ"],
    ]);
    // A day later, only the last 24 hours remain.
    ingest(st, [], upload([msg(-127, stream(basal(NOW + 86400 - 200, 3, 800)), NOW + 86400, 10, "history")]), NOW + 86400);
    expect(view(st, NOW + 86400).basalHistory.map((b) => b.at)).toEqual([NOW - 300, NOW + 86400 - 200]);
  });

  it("keeps the latest site and cartridge change", () => {
    const st = emptyState();
    const cannula = (at: number) => `3d00${le(pump(at), 4)}${le(6, 4)}${f32(0.3)}${le(3, 4)}${"00".repeat(8)}`;
    const cartridge = (at: number, u: number) => `2100${le(pump(at), 4)}${le(7, 4)}${le(u, 4)}${f32(u + 5)}${"00".repeat(8)}`;
    ingest(st, [], upload([
      clock(NOW - 10),
      msg(-127, stream(cartridge(NOW - 3 * 86400, 200), cannula(NOW - 2 * 86400), cannula(NOW - 5 * 86400)), NOW - 5, 4, "history"),
    ]), NOW);
    const v = view(st, NOW);
    expect(v.siteChange).toEqual({ at: NOW - 2 * 86400, primeUnits: 0.3 });
    expect(v.cartridgeChange).toEqual({ at: NOW - 3 * 86400, units: 200 });
  });

  it("drops a current bolus the pump never reported finishing", () => {
    const st = emptyState();
    ingest(st, [], upload([clock(NOW), msg(45, currentBolus(2, 9, NOW, 1000, 7), NOW)]), NOW);
    expect(view(st, NOW + 60).currentBolus).toEqual({ id: 9, units: 1, at: NOW, auto: true, ...NO_INPUTS });
    expect(view(st, NOW + 2 * 3600).currentBolus).toBeNull();
  });

  it("counts what it can't decode, and never keeps cargo", () => {
    const st = emptyState();
    const settings = "0144656661756c740000000000000000000007"; // an IDPSettings-like blob
    ingest(st, [], upload([
      msg(-3, "00", NOW),
      msg(65, settings, NOW, 2),
      msg(-127, stream(`ae01${"00".repeat(24)}`), NOW, 3, "history"),
    ], { events: [{ bits: 1024, at: NOW }] }), NOW);
    expect(st.unknown).toEqual({ "status:-3": 1, "historyType:430": 1 });
    expect(st.invalid).toEqual({ IDPSettings: 1 });
    expect(st.events).toEqual({ bolusChange: 1 });
    expect(JSON.stringify(st)).not.toContain(settings);
    expect(view(st, NOW, true).diagnostics).toMatchObject({ unknown: st.unknown });
  });

  it("validates uploads", () => {
    expect(parseUpload({ messages: [msg(35, "00", NOW)] }, NOW).ok).toBe(true);
    expect(parseUpload(null, NOW).ok).toBe(false);
    expect(parseUpload({ messages: [{ ...msg(35, "0g", NOW) }] }, NOW).ok).toBe(false);
    expect(parseUpload({ messages: [{ ...msg(200, "00", NOW) }] }, NOW).ok).toBe(false);
    expect(parseUpload({ messages: [{ ...msg(35, "00", NOW), ch: "events" }] }, NOW).ok).toBe(false);
    expect(parseUpload({ messages: [msg(35, "00", NOW + 7 * 86400)] }, NOW).ok).toBe(false);
    expect(parseUpload({ messages: Array(2001).fill(msg(35, "00", NOW)) }, NOW).ok).toBe(false);
    expect(parseUpload({ utcOffset: 99 * 3600, messages: [] }, NOW).ok).toBe(false);
    expect(parseUpload({ events: [{ bits: -1, at: NOW }] }, NOW).ok).toBe(false);
  });
});
