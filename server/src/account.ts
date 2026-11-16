import { DurableObject } from "cloudflare:workers";
import type { Result } from "./device";
import type { Env } from "./index";
import { emptyState, ingest, parseUpload, view, type PumpState, type PumpView } from "./pumpstate";

/**
 * Pump data for one Dexcom account (named by its account ID): the account's pump phone uploads
 * what it overhears from the pump, and every phone on the account reads the decoded result.
 */
export class Account extends DurableObject<Env> {
  // One in-memory copy shared by every handler, as in Device.
  private state?: PumpState;
  private seen?: string[];

  async ingest(body: unknown): Promise<Result<{ accepted: number }>> {
    const t = now();
    const parsed = parseUpload(body, t);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    const st = await this.load();
    const seen = (this.seen ??= (await this.ctx.storage.get<string[]>("seen")) ?? []);
    const accepted = ingest(st, seen, parsed.value, t);
    await this.ctx.storage.put({ state: st, seen });
    return { ok: true, value: { accepted } };
  }

  async view(debug = false): Promise<PumpView> {
    return view(await this.load(), now(), debug);
  }

  private async load(): Promise<PumpState> {
    this.state ??= (await this.ctx.storage.get<PumpState>("state")) ?? emptyState();
    return this.state;
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}
