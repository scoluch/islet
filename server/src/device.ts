import { DurableObject } from "cloudflare:workers";
import type { Account } from "./account";
import { reportEnded, reportToken, type ActivityTracking } from "./activity";
import {
  activityState, ALERT_TITLES, announce, decide, describe, describePump, evaluate, isStale, normalizeSettings, PUMP_ALERTS,
  pumpAlerts, sortAlerts, STALE_AFTER,
  type ActivityState, type AlertHistory, type AlertKind, type Reading, type Settings,
} from "./alerts";
import { payload, sendLiveActivity, type ApnsConfig, type ApnsEnvironment, type LiveActivityEvent } from "./apns";
import { DexcomClient, DexcomError, isRegion, type Credentials, type Session } from "./dexcom";
import type { PumpAlertInput, PumpView } from "./pumpstate";
import { open, seal } from "./secrets";
import type { Env } from "./index";

/** iOS ends Live Activities after 8 hours; treat ours as gone a little before that. */
const ACTIVITY_LIFETIME = 8 * 3600 - 120;
/** Fetch enough history for the two-hour sparkline plus the rate-of-change window. */
const FETCH_MINUTES = 150;
const FETCH_COUNT = 32;

interface DeviceState extends ActivityTracking {
  credentials: string; // sealed Credentials
  session: Session;
  settings: Settings;
  environment: ApnsEnvironment;
  pushToStartToken?: string;
  pinned: boolean;
  lastAlertAt?: number;
  lastAlerts: AlertKind[];
  /** When each alert kind was last active; an alert sounds once per episode, not on every flicker. */
  alertHistory?: AlertHistory;
  /** Alerts the user dismissed; don't restart for these until conditions clear. */
  suppressed: AlertKind[];
  lastReading?: Reading;
  lastPushedReadingAt?: number;
  /** The pump line last pushed, so a change in it is pushed even without a new reading. */
  lastPumpNote?: string;
  lastPollAt?: number;
  failures: number;
  lastError?: string;
  /** Set when Dexcom rejects the credentials; polling stops until the app re-registers. */
  fatalError?: string;
  lastPush?: { at: number; event: string; status: number; reason?: string };
}

export interface RegisterInput {
  credentials: Credentials;
  settings?: unknown;
  environment?: ApnsEnvironment;
  pushToStartToken?: string;
}

export interface PatchInput {
  settings?: unknown;
  environment?: ApnsEnvironment;
  pinned?: boolean;
  pushToStartToken?: string | null;
  /** The app reports the running activity's update token, or `null` when the phone has no activity at all. */
  activity?: { id: string; token: string } | null;
  /** With `activity: null`: the user ended it on purpose, so don't restart for the current alerts. */
  suppress?: boolean;
  /** One activity is over; `dismissed` if it was removed from the Lock Screen. Ignored unless it's the current one. */
  activityEnded?: { id: string; dismissed?: boolean };
}

export type Result<T = unknown> = { ok: true; value: T } | { ok: false; status: number; error: string };

export class Device extends DurableObject<Env> {
  private state?: DeviceState;

  // MARK: RPC

  async register(input: RegisterInput): Promise<Result<Record<string, unknown>>> {
    const { credentials } = input;
    if (!credentials?.username || !credentials.password || !isRegion(credentials.region)) {
      return { ok: false, status: 400, error: "credentials.username, .password and .region are required" };
    }
    // Validate up front so the app can show a sign-in error immediately.
    const client = new DexcomClient(credentials);
    try {
      await client.authenticate();
    } catch (e) {
      return { ok: false, status: e instanceof DexcomError && e.isFatal ? 401 : 502, error: String((e as Error).message) };
    }
    const previous = await this.load();
    this.state = {
      credentials: await seal(credentials, this.env.CREDENTIALS_KEY),
      session: client.session,
      settings: normalizeSettings(input.settings),
      environment: input.environment === "production" ? "production" : "sandbox",
      pushToStartToken: input.pushToStartToken ?? previous?.pushToStartToken,
      activity: previous?.activity,
      endedActivities: previous?.endedActivities,
      pinned: previous?.pinned ?? false,
      lastAlerts: previous?.lastAlerts ?? [],
      alertHistory: previous?.alertHistory,
      suppressed: previous?.suppressed ?? [],
      failures: 0,
    };
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    return { ok: true, value: await this.status() };
  }

  async patch(input: PatchInput): Promise<Result<Record<string, unknown>>> {
    const st = await this.load();
    if (!st) return { ok: false, status: 404, error: "Device not registered" };
    let pollSoon = false;
    if (input.settings !== undefined) {
      st.settings = normalizeSettings(input.settings);
      pollSoon = true;
    }
    if (input.environment === "sandbox" || input.environment === "production") st.environment = input.environment;
    if (input.pinned !== undefined) {
      st.pinned = input.pinned;
      if (input.pinned) st.suppressed = [];
    }
    if (input.pushToStartToken !== undefined) st.pushToStartToken = input.pushToStartToken ?? undefined;
    if (input.activity === null) {
      st.activity = undefined;
      st.pinned = false;
      if (input.suppress) st.suppressed = [...st.lastAlerts];
    } else if (input.activity?.id && input.activity.token) {
      if (reportToken(st, input.activity, now())) {
        // We'd lost track of this one: refresh it, or end it if it's no longer needed.
        st.lastPushedReadingAt = undefined;
        pollSoon = true;
      }
    }
    if (input.activityEnded?.id && reportEnded(st, input.activityEnded.id)) {
      st.pinned = false;
      // Dismissed from the Lock Screen: the user doesn't want it for these alerts.
      if (input.activityEnded.dismissed) st.suppressed = [...st.lastAlerts];
    }
    await this.save();
    if (pollSoon) await this.pollSoon();
    return { ok: true, value: await this.status() };
  }

  async status(): Promise<Record<string, unknown>> {
    const st = await this.load();
    if (!st) return { registered: false };
    const alarm = await this.ctx.storage.getAlarm();
    return {
      registered: true,
      environment: st.environment,
      polling: alarm !== null,
      nextPollAt: alarm ? Math.floor(alarm / 1000) : null,
      lastPollAt: st.lastPollAt ?? null,
      lastReading: st.lastReading ?? null,
      alerts: st.lastAlerts,
      pinned: st.pinned,
      activity: st.activity ? { running: true, id: st.activity.id, hasToken: !!st.activity.token, startedAt: st.activity.startedAt } : { running: false },
      hasPushToStartToken: !!st.pushToStartToken,
      lastPush: st.lastPush ?? null,
      error: st.fatalError ?? st.lastError ?? null,
    };
  }

  async remove(): Promise<void> {
    const st = await this.load();
    if (st?.activity?.token && st.lastReading) {
      const state = activityState([st.lastReading], st.settings, []);
      if (state) await this.push(st, st.activity.token, { event: "end", state }).catch(() => {});
    }
    this.state = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async pollNow(): Promise<Record<string, unknown>> {
    await this.poll();
    return this.status();
  }

  // MARK: Pump data
  // Pump data belongs to the Dexcom account, so every phone signed in to it shares one Account.

  /** From the account's pump phone: messages it overheard from the pump (see pumpstate.ts). */
  async pumpIngest(body: unknown): Promise<Result<{ accepted: number }>> {
    const account = await this.account();
    if (!account.ok) return account;
    return account.value.ingest(body);
  }

  async pumpView(debug = false): Promise<Result<PumpView>> {
    const account = await this.account();
    if (!account.ok) return account;
    return { ok: true, value: await account.value.view(debug) };
  }

  /** From the Account: the pump's alarms changed, so re-evaluate now rather than at the next poll. */
  async pumpChanged(): Promise<void> {
    const st = await this.load();
    if (!st || st.fatalError) return;
    const soon = Date.now() + 2_000;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > soon) await this.ctx.storage.setAlarm(soon);
  }

  /** What the pump alert rules need, and a subscription to `pumpChanged`. Null without pump data. */
  private async pumpAlertInput(): Promise<PumpAlertInput | null> {
    const account = await this.account();
    if (!account.ok) return null;
    try {
      return await account.value.alerting(this.ctx.id.toString());
    } catch {
      return null;
    }
  }

  private async account(): Promise<Result<DurableObjectStub<Account>>> {
    const st = await this.load();
    if (!st) return { ok: false, status: 404, error: "Device not registered" };
    const accountId = st.session.accountId?.toLowerCase();
    if (!accountId) return { ok: false, status: 409, error: "No Dexcom account ID yet: the server hasn't signed in to Dexcom for this device" };
    return { ok: true, value: this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName(accountId)) };
  }

  // MARK: Polling

  override async alarm(): Promise<void> {
    await this.poll();
  }

  private async poll(): Promise<void> {
    const st = await this.load();
    if (!st || st.fatalError) return;
    const t = now();

    let readings: Reading[];
    try {
      const credentials = await open<Credentials>(st.credentials, this.env.CREDENTIALS_KEY);
      const client = new DexcomClient(credentials, st.session);
      readings = await client.readings(FETCH_MINUTES, FETCH_COUNT);
      st.session = client.session;
      st.failures = 0;
      st.lastError = undefined;
    } catch (e) {
      st.failures += 1;
      st.lastError = String((e as Error).message);
      if (e instanceof DexcomError && e.isFatal) st.fatalError = st.lastError;
      await this.save();
      await this.scheduleNext();
      return;
    }

    st.lastPollAt = t;
    st.lastReading = readings.at(-1) ?? st.lastReading;
    if (st.activity && t - st.activity.startedAt > ACTIVITY_LIFETIME) {
      const { token } = st.activity;
      const last = token ? activityState(readings, st.settings, []) : null;
      st.activity = undefined;
      if (token && last) await this.push(st, token, { event: "end", state: last });
    }

    const stale = isStale(readings, t);
    const pump = await this.pumpAlertInput();
    const pumpActive = pumpAlerts(pump, st.settings.alerts, t);
    // Pump alerts don't depend on the CGM, so they're evaluated even while glucose is stale.
    const alerts = sortAlerts([...evaluate(readings, st.settings.alerts, t, st.lastAlerts), ...pumpActive]);
    // While stale, show the last known glucose alerts rather than none.
    const shown = stale ? sortAlerts([...st.lastAlerts.filter((a) => !PUMP_ALERTS.includes(a)), ...pumpActive]) : alerts;
    const clearAfter = st.settings.alerts.clearAfterMinutes * 60;
    let fresh: AlertKind[] = [];
    if (stale) {
      // Signal loss isn't recovery: keep the alert clock running so a running activity stays up and
      // still lingers for the full clear-after period once readings resume. Glucose alerts,
      // suppressions and history are left as they were; pump alerts carry on.
      if ((st.activity && st.lastAlerts.length > 0) || pumpActive.length > 0) st.lastAlertAt = t;
      if (pumpActive.length > 0) {
        const result = announce(pumpActive, st.alertHistory ?? {}, t, clearAfter);
        fresh = result.announce;
        st.alertHistory = result.history;
      }
    } else {
      if (alerts.length > 0) st.lastAlertAt = t;
      else st.suppressed = [];
      const result = announce(alerts, st.alertHistory ?? {}, t, clearAfter);
      fresh = result.announce;
      st.alertHistory = result.history;
    }

    const state = activityState(readings, st.settings, shown, pump);
    if (state) await this.applyPolicy(st, state, stale ? pumpActive : alerts, fresh, stale, t, pump);

    st.lastAlerts = shown;
    await this.save();
    await this.scheduleNext();
  }

  /** `fresh` are the alerts to announce with sound; `stale` means no reading for 15 minutes. */
  private async applyPolicy(
    st: DeviceState, state: ActivityState, alerts: AlertKind[], fresh: AlertKind[], stale: boolean, t: number,
    pump: PumpAlertInput | null,
  ): Promise<void> {
    const keepAlive = st.pinned || st.settings.alerts.alwaysOn;
    const decision = decide({
      alerts,
      isRunning: !!st.activity,
      keepAlive,
      lastAlertAt: st.lastAlertAt,
      clearAfter: st.settings.alerts.clearAfterMinutes * 60,
      now: t,
      stale,
    });
    const top = fresh[0] ?? alerts[0];
    const pumpText = top ? describePump(top, pump, t) : null;
    const alert = {
      title: pumpText?.title ?? (top ? ALERT_TITLES[top] : "Glucose"),
      body: pumpText ? `${pumpText.body} ${describe(state)}` : describe(state),
      sound: fresh.length > 0,
    };

    // Kept in Workers Logs, to see why an activity did or didn't change. No glucose values or tokens.
    console.log(JSON.stringify({
      decision, alerts, stale, pinned: st.pinned, suppressed: st.suppressed, environment: st.environment,
      activity: st.activity ? { id: st.activity.id, hasToken: !!st.activity.token, age: t - st.activity.startedAt } : null,
      lastPush: st.lastPush ?? null,
    }));

    switch (decision) {
      case "start": {
        const onlySuppressed = alerts.length > 0 && alerts.every((a) => st.suppressed.includes(a));
        if (onlySuppressed && !keepAlive) return;
        if (!st.pushToStartToken) {
          st.lastError = "Can't start a Live Activity yet: open Islet once so it can register for push-to-start";
          return;
        }
        const result = await this.push(st, st.pushToStartToken, { event: "start", state, alert });
        // The phone can report the new activity before APNs has answered us; keep what it said.
        if (result.ok) st.activity ??= { startedAt: t };
        else if (result.tokenInvalid) st.pushToStartToken = undefined;
        break;
      }
      case "update": {
        const token = st.activity?.token;
        // Only push when there's something new: a fresh reading or a change in alerts.
        if (!token || (st.lastPushedReadingAt === state.timestamp && fresh.length === 0 && sameAlerts(st.lastAlerts, state.alerts) &&
          st.lastPumpNote === state.pumpNote)) return;
        st.lastPumpNote = state.pumpNote;
        const result = await this.push(st, token, { event: "update", state, alert: fresh.length > 0 ? alert : undefined });
        if (result.tokenInvalid && st.activity?.token === token) st.activity = undefined;
        break;
      }
      case "end": {
        const token = st.activity?.token;
        const result = token ? await this.push(st, token, { event: "end", state }) : undefined;
        // If the push didn't get through, keep the activity and end it at the next poll.
        if (result && !result.ok && !result.tokenInvalid) return;
        // Without a token we can't end it; the app reports it again when it next runs.
        if (st.activity?.token === token) st.activity = undefined;
        break;
      }
      case "none":
        break;
    }
  }

  private async push(st: DeviceState, token: string, e: LiveActivityEvent) {
    const config: ApnsConfig = {
      teamId: this.env.APNS_TEAM_ID,
      keyId: this.env.APNS_KEY_ID,
      privateKey: this.env.APNS_PRIVATE_KEY,
      topic: this.env.APNS_TOPIC,
    };
    const t = now();
    const urgent = e.event === "start" || (e.event === "update" && !!e.alert) || e.state.alerts.length > 0;
    try {
      const result = await sendLiveActivity(config, st.environment, token, payload(e, t, STALE_AFTER), urgent);
      st.lastPush = { at: t, event: e.event, status: result.status, reason: result.reason };
      if (result.ok) st.lastPushedReadingAt = e.state.timestamp;
      return result;
    } catch (err) {
      st.lastPush = { at: t, event: e.event, status: 0, reason: String((err as Error).message) };
      return { ok: false, status: 0, tokenInvalid: false };
    }
  }

  /** Poll just after the next reading is due (Dexcom publishes every 5 minutes), backing off on errors. */
  private async scheduleNext(): Promise<void> {
    const st = this.state;
    if (!st || st.fatalError) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nowMs = Date.now();
    let next: number;
    if (st.failures > 0) {
      next = nowMs + Math.min(60_000 * 2 ** (st.failures - 1), 15 * 60_000);
    } else if (st.lastReading) {
      const due = (st.lastReading.t + 5 * 60 + 15) * 1000;
      const age = nowMs / 1000 - st.lastReading.t;
      if (due > nowMs + 5_000) next = Math.min(due, nowMs + 330_000);
      else next = nowMs + (age > 30 * 60 ? 5 * 60_000 : 60_000); // late reading, or sensor offline
    } else {
      next = nowMs + 5 * 60_000;
    }
    await this.ctx.storage.setAlarm(next);
  }

  /** Re-evaluate shortly after a settings change, coalescing bursts of edits. */
  private async pollSoon(): Promise<void> {
    const soon = Date.now() + 10_000;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > soon) await this.ctx.storage.setAlarm(soon);
  }

  // MARK: Storage
  // One in-memory object shared by every handler, so concurrent requests (e.g. a token arriving
  // while a poll awaits Dexcom) mutate the same state instead of overwriting each other's copies.

  private async load(): Promise<DeviceState | undefined> {
    this.state ??= await this.ctx.storage.get<DeviceState>("state");
    return this.state;
  }

  private async save(): Promise<void> {
    if (this.state) await this.ctx.storage.put("state", this.state);
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function sameAlerts(a: AlertKind[], b: AlertKind[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
