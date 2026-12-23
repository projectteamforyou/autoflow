/**
 * Two devices that sync the same items must settle: nothing goes back up after a download, a failed
 * sync does not repeat its conflict copies, and an item written by a newer app is neither overwritten
 * nor allowed to stop the sync. The server is a small in-memory one; crypto, IndexedDB and store are real.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow, createProfile, flowContentHash, sha256Hex, stableStringify, type Flow, type InputProfile } from "@autoflow/core";

type Item = { kind: "flow" | "profile"; id: string; revision: number; deleted: boolean; contentHash: string | null; ciphertext?: string | null; iv?: string | null; seq: number };
const server = new Map<string, Item>();
const puts: string[] = [];
let seq = 0;
let dropPuts = false;

vi.mock("./api", async (orig) => {
  const mod = await orig<typeof import("./api")>();
  return {
    ...mod,
    api: vi.fn(async (path: string, init: { method?: string; headers?: Record<string, string>; json?: { ciphertext: string; iv: string; contentHash: string } } = {}) => {
      if (path.startsWith("/v1/sync?")) {
        const since = Number(new URLSearchParams(path.split("?")[1]).get("since"));
        return { items: [...server.values()].filter((i) => i.seq > since).sort((a, b) => a.seq - b.seq), cursor: String(seq), hasMore: false };
      }
      const [, kind, id] = /items\/(\w+)\/(.+)$/.exec(path)!;
      const key = `${kind}:${id}`;
      const cur = server.get(key);
      if (!init.method) {
        if (cur) return { item: cur };
        throw new mod.ApiError(404, "not_found", "gone");
      }
      if (dropPuts) throw new mod.ApiError(0, "network", "offline");
      if ((cur?.revision ?? 0) !== Number(init.headers?.["If-Match"])) throw new mod.ApiError(409, "conflict", "The item changed on the server", { error: { details: { current: cur ?? null } } });
      const next: Item = { kind: kind as "flow", id: id!, revision: (cur?.revision ?? 0) + 1, deleted: init.method === "DELETE", contentHash: init.json?.contentHash ?? null, ciphertext: init.json?.ciphertext, iv: init.json?.iv, seq: ++seq };
      server.set(key, next);
      if (init.method === "PUT") puts.push(key);
      return { item: next };
    }),
  };
});

const { db, kv } = await import("./db");
const { seal } = await import("./crypto");
const { useStore } = await import("./store");
const { leaveAccount } = await import("./account");
const { setSyncKey, syncNow } = await import("./sync");
const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

/** What another device uploads. */
async function other(kind: "flow" | "profile", value: Flow | InputProfile | Record<string, unknown>) {
  const v = value as { id: string };
  const sealed = await seal(JSON.stringify(value), key);
  const contentHash = kind === "flow" ? await flowContentHash(value as Flow) : await sha256Hex(stableStringify(value));
  server.set(`${kind}:${v.id}`, { kind, id: v.id, revision: (server.get(`${kind}:${v.id}`)?.revision ?? 0) + 1, deleted: false, contentHash, ciphertext: sealed.data, iv: sealed.iv, seq: ++seq });
}

beforeEach(async () => {
  server.clear();
  puts.length = 0;
  dropPuts = false;
  setSyncKey(key);
  await useStore.getState().init();
});
afterEach(async () => {
  await useStore.getState().wipeLocalData();
  await kv.del("sync:state");
});

test("a downloaded profile is not uploaded again, and the next edit from the other device is no conflict", async () => {
  const p = createProfile("Work", "p_1");
  await other("profile", p);
  expect(await syncNow()).toMatchObject({ downloaded: 1, uploaded: 0 });
  expect(await syncNow()).toMatchObject({ downloaded: 0, uploaded: 0, conflicts: 0 });
  await other("profile", { ...p, name: "Work 2", updatedAt: new Date(Date.now() + 5000).toISOString() });
  expect(await syncNow()).toMatchObject({ downloaded: 1, uploaded: 0, conflicts: 0 });
  expect(useStore.getState().profiles.map((x) => x.name)).toEqual(["Work 2"]);
  expect(puts).toEqual([]);
});

test("the same profile on both devices (restored from one backup) is not a conflict", async () => {
  const p = createProfile("Work", "p_1");
  await useStore.getState().saveProfile(p);
  await other("profile", { ...p, updatedAt: "2026-01-01T00:00:00.000Z" });
  expect(await syncNow()).toMatchObject({ conflicts: 0 });
  expect(useStore.getState().profiles).toHaveLength(1);
});

test("a flow from a device with fields this version drops is not sent back without them", async () => {
  const f = createFlow({ id: "f_1", name: "From tomorrow" });
  await other("flow", { ...f, futureField: { keep: true } });
  await syncNow();
  await syncNow();
  expect(useStore.getState().flows).toHaveLength(1);
  expect(puts).toEqual([]);
});

test("losing the connection after a conflict does not add a second copy on the next sync", async () => {
  await useStore.getState().saveFlow(createFlow({ id: "f_1", name: "Base" }), { snapshot: false });
  await syncNow();
  await useStore.getState().saveFlow({ ...useStore.getState().flows[0]!, name: "Here" }, { snapshot: false });
  await other("flow", createFlow({ id: "f_1", name: "There" }));
  dropPuts = true;
  await expect(syncNow()).rejects.toMatchObject({ status: 0 });
  await expect(syncNow()).rejects.toMatchObject({ status: 0 });
  dropPuts = false;
  await syncNow();
  expect(useStore.getState().flows.map((f) => f.name).sort()).toEqual(["Here", "There (conflict)"]);
  expect(await syncNow()).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: 0 });
});

test("an item this version cannot read is reported, never overwritten, and read after an update", async () => {
  const f = createFlow({ id: "f_new", name: "Mine" });
  await useStore.getState().saveFlow(f, { snapshot: false });
  await syncNow();
  const future = { ...f, name: "Newer", steps: [{ id: "s", type: "fromTheFuture" }] };
  await other("flow", future);
  expect(await syncNow()).toMatchObject({ newer: 1 });
  // Edited here meanwhile, next to another flow: only the other one goes up.
  const revision = server.get("flow:f_new")!.revision;
  await useStore.getState().saveFlow({ ...useStore.getState().flows[0]!, name: "Mine, edited" }, { snapshot: false });
  await useStore.getState().saveFlow(createFlow({ id: "f_other", name: "Other" }), { snapshot: false });
  puts.length = 0;
  expect(await syncNow()).toMatchObject({ uploaded: 1, newer: 1 });
  expect(puts).toEqual(["flow:f_other"]);
  expect(server.get("flow:f_new")!.revision).toBe(revision);

  // The app was updated since: everything is asked for again, and what it can read now is merged.
  const state = (await kv.get<Record<string, { newer?: string }>>("sync:state"))!;
  expect(state["flow:f_new"]!.newer).toBeTruthy();
  state["flow:f_new"]!.newer = "0.0.1";
  await kv.set("sync:state", state);
  const cur = server.get("flow:f_new")!;
  const readable = { ...f, name: "Newer" };
  const sealed = await seal(JSON.stringify(readable), key);
  server.set("flow:f_new", { ...cur, contentHash: await flowContentHash(readable), ciphertext: sealed.data, iv: sealed.iv });
  const r = await syncNow();
  expect(r.newer).toBe(0);
  expect(useStore.getState().flows.map((x) => x.name).sort()).toEqual(["Mine, edited", "Newer (conflict)", "Other"]);
});

test("signing out while a sync runs leaves nothing for the next account", async () => {
  await useStore.getState().updateSettings({ sync: { enabled: true, accountId: "a" } });
  await other("flow", createFlow({ id: "f_1", name: "Base" }));
  const running = syncNow().catch(() => undefined);
  await leaveAccount();
  await running;
  expect(await kv.get("sync:state")).toBeUndefined();
  expect(useStore.getState().settings.sync).toEqual({ enabled: false });
});

test("records that a newer tab saved and this one cannot read are not deleted from the account", async () => {
  const f = await useStore.getState().saveFlow(createFlow({ id: "f_1", name: "Mine" }), { snapshot: false });
  const p = createProfile("Work", "p_1");
  await useStore.getState().saveProfile(p);
  await syncNow();
  await db.put("flows", { ...f, steps: [{ id: "s", type: "fromTheFuture" }] });
  await db.put("profiles", { ...p, layers: "fromTheFuture" });
  useStore.setState({ flows: [], profiles: [] }); // what this tab keeps after reading them again (lib/tabs.ts)
  expect(await syncNow()).toMatchObject({ deleted: 0 });
  expect([...server.values()].some((i) => i.deleted)).toBe(false);
});
