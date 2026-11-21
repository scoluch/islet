// The pump data kept for one Dexcom account, and how uploads update it. Pure: the Account Durable
// Object (account.ts) owns storage. Only derived values are kept, never raw cargo, so therapy
// settings (profiles, ratios, targets) that pass through an upload are never persisted.
import {
  alarmInfo, clockOffset, decodeHistoryEntry, MALFUNCTION, decodeStatus, eventNames, hexToBytes, HISTORY_STREAM_OPCODE, isAutoBolus,
  parseHistoryStream, pumpTimeToUnix, BOLUS_TYPE, type BasalSource, type BolusObservation, type Channel,
} from "./pump";

export const MAX_MESSAGES = 2000;
export const MAX_EVENTS = 2000;
/** The view shows the last 24 hours of boluses; keep a little more so late history can still merge. */
const BOLUS_WINDOW = 24 * 3600;
const BOLUS_RETENTION = 26 * 3600;
/** Basal history kept for the chart: a day, plus slack for out-of-order uploads. */
const BASAL_WINDOW = 24 * 3600;
const BASAL_RETENTION = 26 * 3600;
/** How many recent message keys to remember for dropping exact duplicates (e.g. a retried upload). */
const SEEN_LIMIT = 3000;
/** A bolus the pump last reported as in progress is assumed over after this long without news. */
const CURRENT_BOLUS_TTL = 3600;
const EXTENDED_BOLUS_TTL = 8 * 3600 + 600;

export interface UploadMessage {
  ch: Channel;
  op: number;
  tx: number;
  cargo: string;
  at: number;
}

export interface Upload {
  utcOffset?: number;
  messages: UploadMessage[];
  events: { bits: number; at: number }[];
}

interface Stamped<T> {
  value: T;
  /** Unix time of the message this came from. */
  at: number;
}

export interface BolusRecord {
  id: number;
  /** UTC; the bolus start when known. */
  startedAt?: number;
  completedAt?: number;
  requested?: number;
  delivered?: number;
  final: boolean;
  source?: number;
  types?: number;
  carbs?: number;
  bg?: number;
  requestType?: number;
  foodUnits?: number;
  correctionUnits?: number;
  /** When we first heard of it. */
  seenAt: number;
}

export interface PumpState {
  /** The pump clock's offset from UTC (pump time − UTC), from TimeSinceReset or else the phone's zone. */
  clock?: { offset: number; source: "pump" | "phone"; at: number };
  updatedAt?: number;
  lastUploadAt?: number;
  iob?: Stamped<number>;
  /** A bare number is the rate as stored before the source was tracked. */
  basal?: Stamped<Basal | number>;
  cartridge?: Stamped<number>;
  /** A bare number is the percentage as stored before charging was tracked. */
  battery?: Stamped<number | { percent: number; charging?: boolean }>;
  /** The pump's active alarms and malfunctions, by bit, with when we first saw each (UTC). */
  alarms?: Flags;
  malfunctions?: Flags;
  cgm?: Stamped<{ startedAt: number; endsAt: number } | null>;
  /** Basal rates over the last day, oldest first: one point per BasalDelivery record or status reply. */
  basalHistory?: (Basal & { at: number })[];
  /** The latest completed infusion set prime and cartridge fill (UTC). */
  siteChange?: { at: number; primeUnits: number };
  cartridgeChange?: { at: number; units: number };
  /** The bolus CurrentBolusStatus last reported, or null when it reported none. */
  current?: Stamped<number | null>;
  boluses: Record<string, BolusRecord>;
  /** Counters of opcodes/history types we don't recognize, cargo we couldn't parse, and events. */
  unknown: Record<string, number>;
  invalid: Record<string, number>;
  events: Record<string, number>;
}

export interface Flags {
  /** Unix time of the status message these came from. */
  at: number;
  since: Record<string, number>;
}

export interface Basal {
  unitsPerHour: number;
  profileUnitsPerHour?: number;
  source?: BasalSource;
}

export const emptyState = (): PumpState => ({ boluses: {}, unknown: {}, invalid: {}, events: {} });

// MARK: Validation

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const isInt = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
/** Unix seconds from 2020 to a day past now. */
const isTime = (v: unknown, now: number): v is number => typeof v === "number" && Number.isFinite(v) && v > 1_577_836_800 && v < now + 86400;

export function parseUpload(input: unknown, now: number): Parsed<Upload> {
  const body = input as Partial<Record<keyof Upload, unknown>> | null;
  if (!body || typeof body !== "object") return { ok: false, error: "Expected a JSON object" };
  const { messages = [], events = [], utcOffset } = body;
  if (!Array.isArray(messages) || !Array.isArray(events)) return { ok: false, error: "messages and events must be arrays" };
  if (messages.length > MAX_MESSAGES) return { ok: false, error: `At most ${MAX_MESSAGES} messages per upload` };
  if (events.length > MAX_EVENTS) return { ok: false, error: `At most ${MAX_EVENTS} events per upload` };
  if (utcOffset !== undefined && !isInt(utcOffset, -16 * 3600, 16 * 3600)) return { ok: false, error: "utcOffset must be seconds east of UTC" };
  for (const [i, m] of messages.entries()) {
    const ok = m && typeof m === "object" && (m.ch === "status" || m.ch === "history") && isInt(m.op, -128, 127) &&
      isInt(m.tx, 0, 255) && typeof m.cargo === "string" && m.cargo.length <= 510 && hexToBytes(m.cargo) !== null && isTime(m.at, now);
    if (!ok) return { ok: false, error: `messages[${i}] must be { ch: "status"|"history", op: int8, tx: uint8, cargo: hex, at: unix seconds }` };
  }
  for (const [i, e] of events.entries()) {
    if (!e || typeof e !== "object" || !isInt(e.bits, 0, 0xffffffff) || !isTime(e.at, now)) {
      return { ok: false, error: `events[${i}] must be { bits: uint32, at: unix seconds }` };
    }
  }
  return { ok: true, value: { utcOffset: utcOffset as number | undefined, messages, events } };
}

// MARK: Ingest

/** A compact key identifying a message, for dropping exact duplicates without keeping its cargo. */
export function messageKey(m: UploadMessage): string {
  const cargo = m.cargo.toLowerCase();
  let h = 0x811c9dc5; // FNV-1a over the cargo
  for (let i = 0; i < cargo.length; i++) h = Math.imul(h ^ cargo.charCodeAt(i), 0x01000193);
  return `${m.ch[0]}${m.op}.${m.tx}.${Math.floor(m.at)}.${(h >>> 0).toString(36)}`;
}

/**
 * Applies an upload to `st` (mutating it) and returns how many messages were new. `seen` holds the
 * keys of recently ingested messages and events, oldest first; it is updated in place.
 */
export function ingest(st: PumpState, seen: string[], upload: Upload, now: number): number {
  const seenSet = new Set(seen);
  const fresh = upload.messages.filter((m) => {
    const key = messageKey(m);
    if (seenSet.has(key)) return false;
    seenSet.add(key);
    seen.push(key);
    return true;
  });
  const freshEvents = upload.events.filter((e) => {
    const key = `e${e.bits}.${Math.floor(e.at)}`;
    if (seenSet.has(key)) return false;
    seenSet.add(key);
    seen.push(key);
    return true;
  });
  if (seen.length > SEEN_LIMIT) seen.splice(0, seen.length - SEEN_LIMIT);

  st.lastUploadAt = now;
  updateClock(st, fresh, upload.utcOffset);
  const offset = st.clock?.offset ?? 0;
  const toUnix = (t: number) => pumpTimeToUnix(t, offset);

  for (const m of [...fresh].sort((a, b) => a.at - b.at)) {
    const cargo = hexToBytes(m.cargo)!;
    st.updatedAt = Math.max(st.updatedAt ?? 0, m.at);
    if (m.ch === "history") {
      if (m.op !== HISTORY_STREAM_OPCODE) {
        bump(st.unknown, `history:${m.op}`);
        continue;
      }
      const entries = parseHistoryStream(cargo);
      if (!entries) {
        bump(st.invalid, "HistoryLogStream");
        continue;
      }
      for (const entry of entries) {
        const event = decodeHistoryEntry(entry);
        if (event.kind === "bolus") mergeBolus(st, event.bolus, toUnix, now);
        else if (event.kind === "siteChange") {
          const at = toUnix(event.pumpTime);
          if (!st.siteChange || at > st.siteChange.at) st.siteChange = { at, primeUnits: event.primeUnits };
        } else if (event.kind === "cartridgeChange") {
          const at = toUnix(event.pumpTime);
          if (!st.cartridgeChange || at > st.cartridgeChange.at) st.cartridgeChange = { at, units: event.units };
        } else if (event.kind === "basal") {
          const { pumpTime, ...basal } = event.basal;
          set(st, "basal", basal, toUnix(pumpTime));
          recordBasal(st, basal, toUnix(pumpTime));
        }
        else if (event.kind === "unknown") bump(st.unknown, `historyType:${entry.type}`);
      }
      continue;
    }

    const msg = decodeStatus(m.op, cargo);
    switch (msg.kind) {
      case "iob":
        set(st, "iob", msg.units, m.at);
        break;
      case "basal":
        set(st, "basal", { unitsPerHour: msg.unitsPerHour, profileUnitsPerHour: msg.profileUnitsPerHour }, m.at);
        recordBasal(st, { unitsPerHour: msg.unitsPerHour, profileUnitsPerHour: msg.profileUnitsPerHour }, Math.floor(m.at));
        break;
      case "cartridge":
        set(st, "cartridge", msg.units, m.at);
        break;
      case "battery":
        set(st, "battery", { percent: msg.percent, ...(msg.charging === undefined ? {} : { charging: msg.charging }) }, m.at);
        break;
      case "alarms":
        st.alarms = updateFlags(st.alarms, msg.bits, m.at);
        break;
      case "malfunctions":
        st.malfunctions = updateFlags(st.malfunctions, msg.bits, m.at);
        break;
      case "cgm": {
        const s = msg.session;
        const startedAt = s ? toUnix(s.startedAt) : 0;
        set(st, "cgm", s ? { startedAt, endsAt: s.duration > 0 ? startedAt + s.duration : Math.floor(m.at) + s.remaining } : null, m.at);
        break;
      }
      case "currentBolus":
        if (msg.bolus) mergeBolus(st, msg.bolus, toUnix, now);
        set(st, "current", msg.bolus?.id ?? null, m.at);
        break;
      case "lastBolus":
        if (msg.bolus) mergeBolus(st, msg.bolus, toUnix, now);
        break;
      case "invalid":
        bump(st.invalid, msg.name);
        break;
      case "unknown":
        bump(st.unknown, `status:${m.op}`);
        break;
      case "clock":
      case "ignored":
        break;
    }
  }

  for (const e of freshEvents) for (const name of eventNames(e.bits)) bump(st.events, name);
  pruneBoluses(st, now);
  return fresh.length;
}

/** The newest bitmask wins; a bit that stays set keeps the time it was first seen. */
function updateFlags(previous: Flags | undefined, bits: number[], at: number): Flags {
  if (previous && previous.at > at) return previous;
  const since: Record<string, number> = {};
  for (const bit of bits) since[bit] = previous?.since[bit] ?? Math.floor(at);
  return { at, since };
}

/** A string that changes whenever an alarm or malfunction starts or clears. */
export function alarmSignature(st: PumpState): string {
  const keys = (f: Flags | undefined) => Object.keys(f?.since ?? {}).sort().join(",");
  return `${keys(st.alarms)}|${keys(st.malfunctions)}`;
}

/** Learns the pump's clock offset from its latest TimeSinceReset; until one arrives, uses the phone's zone. */
function updateClock(st: PumpState, messages: UploadMessage[], utcOffset: number | undefined): void {
  for (const m of messages) {
    if (m.ch !== "status" || m.op !== 55) continue;
    const msg = decodeStatus(m.op, hexToBytes(m.cargo)!);
    if (msg.kind !== "clock") continue;
    const offset = clockOffset(msg.pumpTime, Math.round(m.at));
    // A pump clock more than two days out is more likely garbage than a mis-set clock.
    if (Math.abs(offset) > 2 * 86400) continue;
    if (st.clock?.source !== "pump" || m.at >= st.clock.at) st.clock = { offset, source: "pump", at: m.at };
  }
  if (st.clock?.source !== "pump" && utcOffset !== undefined) {
    st.clock = { offset: utcOffset, source: "phone", at: st.lastUploadAt ?? 0 };
  }
}

type StampedKey = "iob" | "basal" | "cartridge" | "battery" | "cgm" | "current";

/** Keeps the newest reading: uploads can arrive out of order (e.g. a backlog after a dropout). */
function set<K extends StampedKey>(st: PumpState, key: K, value: NonNullable<PumpState[K]>["value"], at: number): void {
  const existing = st[key];
  if (existing && existing.at > at) return;
  st[key] = { value, at } as PumpState[K];
}

/** Folds one observation of a bolus into its record. History and status both report the same bolus. */
export function mergeBolus(st: PumpState, o: BolusObservation, toUnix: (t: number) => number, now: number): void {
  const key = String(o.id);
  const startedAt = o.startedAt ? toUnix(o.startedAt) : undefined;
  const completedAt = o.completedAt ? toUnix(o.completedAt) : undefined;
  let r = st.boluses[key];
  // Bolus IDs are 16-bit and eventually repeat: a record from long ago is a different bolus.
  const when = startedAt ?? completedAt;
  if (r && when !== undefined && Math.abs(when - (r.startedAt ?? r.completedAt ?? r.seenAt)) > 2 * 86400) r = undefined;
  r ??= { id: o.id, final: false, seenAt: now };
  // Prefer the earliest start (activation) and the latest completion we hear of.
  if (startedAt !== undefined) r.startedAt = r.startedAt === undefined ? startedAt : Math.min(r.startedAt, startedAt);
  if (completedAt !== undefined) r.completedAt = Math.max(r.completedAt ?? 0, completedAt);
  if (o.requested !== undefined) r.requested = o.requested;
  if (o.source !== undefined) r.source = o.source;
  if (o.types !== undefined) r.types = o.types;
  if (o.carbs !== undefined) r.carbs = o.carbs;
  if (o.bg !== undefined) r.bg = o.bg;
  if (o.requestType !== undefined) r.requestType = o.requestType;
  if (o.foodUnits !== undefined) r.foodUnits = o.foodUnits;
  if (o.correctionUnits !== undefined) r.correctionUnits = o.correctionUnits;
  // Once final, the delivered amount only changes with another final report.
  if (o.delivered !== undefined && (o.final || !r.final)) r.delivered = o.delivered;
  r.final ||= o.final;
  st.boluses[key] = r;
}

/** Adds a basal point in time order (uploads can arrive out of order); one point per second. */
function recordBasal(st: PumpState, basal: Basal, at: number): void {
  const history = (st.basalHistory ??= []);
  const point = { ...basal, at };
  let i = history.length;
  while (i > 0 && history[i - 1]!.at > at) i--;
  if (i > 0 && history[i - 1]!.at === at) {
    // The same moment from history and status: keep what history knows about the source.
    history[i - 1] = { ...point, ...history[i - 1], unitsPerHour: basal.unitsPerHour };
    return;
  }
  history.splice(i, 0, point);
}

function pruneBoluses(st: PumpState, now: number): void {
  if (st.basalHistory) st.basalHistory = st.basalHistory.filter((b) => b.at >= now - BASAL_RETENTION);
  for (const [key, r] of Object.entries(st.boluses)) {
    if ((r.startedAt ?? r.completedAt ?? r.seenAt) < now - BOLUS_RETENTION) delete st.boluses[key];
  }
}

function bump(counters: Record<string, number>, key: string): void {
  counters[key] = (counters[key] ?? 0) + 1;
}

// MARK: Delivery

/** Whether a basal rate delivers nothing. */
const isZero = (b: Basal) => b.source === "suspended" || b.unitsPerHour < 0.0005;

/**
 * Since when the pump has delivered no insulin: its basal rate is zero (suspended, or Control-IQ
 * or a temp rate at 0) and no bolus has run since. Null while it's delivering or we don't know.
 */
export function noDelivery(st: PumpState): { since: number; suspended: boolean } | null {
  if (!st.basal) return null;
  const current: Basal = typeof st.basal.value === "number" ? { unitsPerHour: st.basal.value } : st.basal.value;
  if (!isZero(current)) return null;
  // Walk back over the zero-rate points just before now. Status replies carry no source, so the
  // pump counts as suspended if the latest point that has one says so.
  let since = st.basal.at;
  let suspended: boolean | undefined = current.source ? current.source === "suspended" : undefined;
  const history = st.basalHistory ?? [];
  for (let i = history.length - 1; i >= 0 && history[i]!.at <= st.basal.at + 1; i--) {
    const b = history[i]!;
    if (!isZero(b)) break;
    since = Math.min(since, b.at);
    if (suspended === undefined && b.source) suspended = b.source === "suspended";
  }
  for (const r of Object.values(st.boluses)) {
    const end = r.completedAt ?? r.startedAt;
    if ((r.delivered ?? 0) > 0 && end !== undefined && end > since) since = end;
  }
  return { since: Math.floor(since), suspended: suspended ?? false };
}

export interface AlarmView {
  /** "alarm:2", "malfunction:5". */
  id: string;
  title: string;
  detail: string;
  since: number;
}

function alarmViews(st: PumpState): AlarmView[] {
  const views = (f: Flags | undefined, kind: string, info: (bit: number) => { title: string; detail: string }) =>
    Object.entries(f?.since ?? {}).map(([bit, since]) => ({ id: `${kind}:${bit}`, ...info(Number(bit)), since }));
  return [...views(st.malfunctions, "malfunction", () => MALFUNCTION), ...views(st.alarms, "alarm", alarmInfo)]
    .sort((a, b) => a.since - b.since);
}

/** What the alert rules need from an account's pump (see `pumpAlerts` in alerts.ts). */
export interface PumpAlertInput {
  updatedAt: number | null;
  alarms: AlarmView[];
  noDelivery: { since: number; suspended: boolean } | null;
}

export function alertInput(st: PumpState | undefined): PumpAlertInput {
  if (!st || st.updatedAt === undefined) return { updatedAt: null, alarms: [], noDelivery: null };
  return { updatedAt: Math.floor(st.updatedAt), alarms: alarmViews(st), noDelivery: noDelivery(st) };
}

// MARK: View

export interface BolusView {
  id: number;
  units: number;
  at: number;
  /** Given by Control-IQ, not the user. */
  auto: boolean;
  /** Bolus calculator inputs, when the pump logged them (null otherwise). */
  carbs: number | null;
  bg: number | null;
  foodUnits: number | null;
  correctionUnits: number | null;
}

export interface PumpView {
  available: boolean;
  updatedAt: number | null;
  iob: { units: number; at: number } | null;
  boluses: BolusView[];
  currentBolus: BolusView | null;
  basal: { unitsPerHour: number; profileUnitsPerHour: number | null; source: BasalSource | null; at: number } | null;
  cartridge: { units: number; at: number } | null;
  battery: { percent: number; charging: boolean | null; at: number } | null;
  /** Alarms and malfunctions the pump is showing now, oldest first. */
  alarms: AlarmView[];
  /** Set while the pump delivers no insulin: since when, and whether it's suspended. */
  noDelivery: { since: number; suspended: boolean } | null;
  cgmSession: { startedAt: number; endsAt: number } | null;
  /** Basal rates over the last 24 h, oldest first. Each rate holds until the next point. */
  basalHistory: { at: number; unitsPerHour: number; profileUnitsPerHour: number | null; source: BasalSource | null }[];
  siteChange: { at: number; primeUnits: number } | null;
  cartridgeChange: { at: number; units: number } | null;
  diagnostics?: Record<string, unknown>;
}

/** The points within the window, plus the one before it: the rate in effect when the window starts. */
function basalWindow<T extends { at: number }>(history: T[], start: number): T[] {
  const first = history.findIndex((b) => b.at >= start);
  if (first === -1) return history.slice(-1);
  return history.slice(Math.max(first - 1, 0));
}

function bolusView(r: BolusRecord, units: number, at: number): BolusView {
  return {
    id: r.id, units, at,
    // Control-IQ's own boluses: by delivery source, or by how the request was logged.
    auto: isAutoBolus(r.source) || r.requestType === 2,
    carbs: r.carbs || null,
    bg: r.bg ?? null,
    foodUnits: r.foodUnits ?? null,
    correctionUnits: r.correctionUnits ?? null,
  };
}

export function view(st: PumpState | undefined, now: number, debug = false): PumpView {
  if (!st || st.updatedAt === undefined) {
    return {
      available: false, updatedAt: null, iob: null, boluses: [], currentBolus: null,
      basal: null, cartridge: null, battery: null, alarms: [], noDelivery: null, cgmSession: null, basalHistory: [],
      siteChange: null, cartridgeChange: null,
    };
  }
  const at = (r: BolusRecord) => r.startedAt ?? r.completedAt ?? r.seenAt;
  const boluses = Object.values(st.boluses)
    .filter((r) => (r.delivered ?? 0) > 0 && at(r) >= now - BOLUS_WINDOW)
    .sort((a, b) => at(b) - at(a) || b.id - a.id)
    .map((r) => bolusView(r, r.delivered!, at(r)));

  let currentBolus: BolusView | null = null;
  const current = st.current?.value != null ? st.boluses[String(st.current.value)] : undefined;
  if (current && !current.final && st.current) {
    const ttl = (current.types ?? 0) & BOLUS_TYPE.later ? EXTENDED_BOLUS_TTL : CURRENT_BOLUS_TTL;
    if (now - st.current.at < ttl) {
      currentBolus = bolusView(current, current.requested ?? 0, at(current));
    }
  }

  const stamped = <T, R>(s: Stamped<T> | undefined, f: (v: T) => R): (R & { at: number }) | null =>
    s ? { ...f(s.value), at: Math.floor(s.at) } : null;
  return {
    available: true,
    updatedAt: Math.floor(st.updatedAt),
    iob: stamped(st.iob, (units) => ({ units })),
    boluses,
    currentBolus,
    basal: stamped(st.basal, (b) => {
      const basal = typeof b === "number" ? { unitsPerHour: b } : b;
      return { unitsPerHour: basal.unitsPerHour, profileUnitsPerHour: basal.profileUnitsPerHour ?? null, source: basal.source ?? null };
    }),
    cartridge: stamped(st.cartridge, (units) => ({ units })),
    battery: stamped(st.battery, (b) => typeof b === "number"
      ? { percent: b, charging: null }
      : { percent: b.percent, charging: b.charging ?? null }),
    alarms: alarmViews(st),
    noDelivery: noDelivery(st),
    cgmSession: st.cgm?.value ?? null,
    basalHistory: basalWindow(st.basalHistory ?? [], now - BASAL_WINDOW)
      .map((b) => ({ at: b.at, unitsPerHour: b.unitsPerHour, profileUnitsPerHour: b.profileUnitsPerHour ?? null, source: b.source ?? null })),
    siteChange: st.siteChange ?? null,
    cartridgeChange: st.cartridgeChange ?? null,
    ...(debug ? {
      diagnostics: {
        clock: st.clock ?? null, lastUploadAt: st.lastUploadAt ?? null,
        unknown: st.unknown, invalid: st.invalid, events: st.events,
      },
    } : {}),
  };
}
