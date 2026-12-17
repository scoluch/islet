import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const pushes: { token: string; aps: Record<string, unknown> }[] = [];
let apnsUp = true;
let onPush: () => Promise<void> = async () => {};
vi.mock("../src/apns", async (original) => ({
  ...(await original<typeof import("../src/apns")>()),
  sendLiveActivity: async (_c: unknown, _e: unknown, token: string, body: { aps: Record<string, unknown> }) => {
    pushes.push({ token, aps: body.aps });
    await onPush();
    return apnsUp ? { ok: true, status: 200, tokenInvalid: false } : { ok: false, status: 503, tokenInvalid: false };
  },
}));
let value = 250;
vi.mock("../src/dexcom", async (original) => ({
  ...(await original<typeof import("../src/dexcom")>()),
  DexcomClient: class {
    session = {};
    async readings() {
      const t = Math.floor(Date.now() / 1000);
      return [10, 5, 0].map((m) => ({ t: t - m * 60 - 30, v: value, trend: "Flat" }));
    }
  },
}));

import { DEFAULT_SETTINGS } from "../src/alerts";
import { Device } from "../src/device";
import { seal } from "../src/secrets";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
const now = () => Math.floor(Date.now() / 1000);

async function device(state: Record<string, unknown> = {}) {
  const stored = new Map<string, unknown>([["state", {
    credentials: await seal({ username: "u", password: "p", region: "us" }, KEY),
    session: {}, settings: DEFAULT_SETTINGS, environment: "production", pushToStartToken: "start",
    pinned: false, lastAlerts: [], suppressed: [], failures: 0, ...state,
  }]]);
  let alarm: number | null = null;
  const ctx = {
    id: { toString: () => "device" },
    storage: {
      get: async (k: string) => stored.get(k),
      put: async (k: string, v: unknown) => void stored.set(k, v),
      getAlarm: async () => alarm,
      setAlarm: async (t: number) => void (alarm = t),
      deleteAlarm: async () => void (alarm = null),
    },
  };
  const d = new Device(ctx as never, { CREDENTIALS_KEY: KEY } as never);
  const activity = async () => (await d.status()).activity as { running: boolean; hasToken?: boolean; id?: string };
  const state_ = () => stored.get("state") as { suppressed: string[]; pinned: boolean };
  return { d, activity, state: state_ };
}

const events = () => pushes.map((p) => `${p.aps.event}:${p.token}`);

beforeEach(() => {
  pushes.length = 0;
  onPush = async () => {};
  value = 250;
  apnsUp = true;
});

describe("live activity tracking", () => {
  it("starts, updates and ends an activity", async () => {
    const { d } = await device();
    await d.pollNow();
    await d.patch({ activity: { id: "B", token: "b" } });
    value = 120;
    await d.pollNow();
    expect(events()).toEqual(["start:start", "update:b"]);
  });

  it("keeps the new activity when an older one's end arrives late", async () => {
    const { d, activity, state } = await device({ activity: { startedAt: now() }, lastAlerts: ["high"], pinned: true });
    await d.patch({ activity: { id: "B", token: "b" } });
    await d.patch({ activityEnded: { id: "A", dismissed: true } });
    expect(await activity()).toMatchObject({ running: true, hasToken: true, id: "B" });
    expect(state()).toMatchObject({ suppressed: [], pinned: true });
  });

  it("also when the old one's end arrives before the new one's token", async () => {
    const { d, activity } = await device({ activity: { startedAt: now() }, lastAlerts: ["high"] });
    await d.patch({ activityEnded: { id: "A", dismissed: true } });
    expect(await activity()).toMatchObject({ running: true, hasToken: false });
    await d.patch({ activity: { id: "B", token: "b" } });
    expect(await activity()).toMatchObject({ hasToken: true, id: "B" });
  });

  it("forgets and suppresses the current activity when the user dismisses it", async () => {
    const { d, activity, state } = await device({ activity: { id: "B", token: "b", startedAt: now() }, lastAlerts: ["high"] });
    await d.patch({ activityEnded: { id: "B", dismissed: true } });
    expect(await activity()).toEqual({ running: false });
    expect(state().suppressed).toEqual(["high"]);
    // A token that was still on its way doesn't bring it back.
    await d.patch({ activity: { id: "B", token: "b" } });
    expect(await activity()).toEqual({ running: false });
  });

  it("ends an activity it had lost track of once the phone reports it", async () => {
    value = 120;
    const { d, activity } = await device();
    await d.patch({ activity: { id: "stuck", token: "s" } });
    await d.pollNow();
    expect(events()).toEqual(["end:s"]);
    expect(await activity()).toEqual({ running: false });
  });

  it("tries again when the end push doesn't get through", async () => {
    value = 120;
    const { d, activity } = await device({ activity: { id: "B", token: "b", startedAt: now() - 3600 } });
    apnsUp = false;
    await d.pollNow();
    expect(await activity()).toMatchObject({ running: true, id: "B" });
    apnsUp = true;
    await d.pollNow();
    expect(events()).toEqual(["end:b", "end:b"]);
    expect(await activity()).toEqual({ running: false });
  });

  it("keeps a token that arrives while the start push is still in flight", async () => {
    const { d, activity } = await device();
    onPush = async () => {
      onPush = async () => {};
      await d.patch({ activity: { id: "B", token: "b" } });
    };
    await d.pollNow();
    expect(await activity()).toMatchObject({ hasToken: true, id: "B" });
  });

  it("ends the old activity before replacing it at the 8-hour limit", async () => {
    const { d, activity } = await device({ activity: { id: "A", token: "a", startedAt: now() - 8 * 3600 }, lastAlerts: ["high"] });
    await d.pollNow();
    expect(events()).toEqual(["end:a", "start:start"]);
    expect(await activity()).toMatchObject({ running: true, hasToken: false });
  });
});
