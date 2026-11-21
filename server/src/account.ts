import { DurableObject } from "cloudflare:workers";
import type { Result } from "./device";
import type { Env } from "./index";
import {
  alarmSignature, alertInput, emptyState, ingest, parseUpload, view, type PumpAlertInput, type PumpState, type PumpView,
} from "./pumpstate";

/** A phone that hasn't polled for this long has gone away; stop waking it. */
const DEVICE_TTL = 2 * 86400;

/**
 * Pump data for one Dexcom account (named by its account ID): the account's pump phone uploads
 * what it overhears from the pump, and every phone on the account reads the decoded result.
 */
export class Account extends DurableObject<Env> {
  // One in-memory copy shared by every handler, as in Device.
  private state?: PumpState;
  private seen?: string[];
  /** The account's phones (Device object IDs) and when each last asked for pump alerts. */
  private devices?: Record<string, number>;

  async ingest(body: unknown): Promise<Result<{ accepted: number }>> {
    const t = now();
    const parsed = parseUpload(body, t);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    const st = await this.load();
    const seen = (this.seen ??= (await this.ctx.storage.get<string[]>("seen")) ?? []);
    const before = alarmSignature(st);
    const accepted = ingest(st, seen, parsed.value, t);
    await this.ctx.storage.put({ state: st, seen });
    // An alarm started or cleared: have every phone re-evaluate now instead of at its next poll.
    if (alarmSignature(st) !== before) await this.wakeDevices(t);
    return { ok: true, value: { accepted } };
  }

  async view(debug = false): Promise<PumpView> {
    return view(await this.load(), now(), debug);
  }

  /** For a phone's poll: what its pump alert rules need. Also subscribes it to alarm changes. */
  async alerting(deviceId: string): Promise<PumpAlertInput> {
    const devices = await this.loadDevices();
    if (devices[deviceId] === undefined || now() - devices[deviceId] > 3600) {
      devices[deviceId] = now();
      await this.ctx.storage.put("devices", devices);
    }
    return alertInput(await this.load());
  }

  private async wakeDevices(t: number): Promise<void> {
    const devices = await this.loadDevices();
    const live = Object.entries(devices).filter(([id, seen]) => {
      if (t - seen <= DEVICE_TTL) return true;
      delete devices[id];
      return false;
    });
    await this.ctx.storage.put("devices", devices);
    await Promise.allSettled(live.map(([id]) => this.env.DEVICES.get(this.env.DEVICES.idFromString(id)).pumpChanged()));
  }

  private async load(): Promise<PumpState> {
    this.state ??= (await this.ctx.storage.get<PumpState>("state")) ?? emptyState();
    return this.state;
  }

  private async loadDevices(): Promise<Record<string, number>> {
    this.devices ??= (await this.ctx.storage.get<Record<string, number>>("devices")) ?? {};
    return this.devices;
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}
