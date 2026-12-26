/**
 * "Remember on this device": the key outlives the tab, belongs to one account and passphrase, and makes the app sync by
 * itself. Without it nothing is sent on its own. Only fetch is replaced.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow } from "@autoflow/core";
import { recallKey, rememberKey, syncSession } from "./account";
import { auth } from "./api";
import { AFTER_CHANGE_MS, startAutoSync } from "./autoSync";
import { deriveSyncKey, keyCheck, open, seal } from "./crypto";
import { kv } from "./db";
import { errorText } from "./errorText";
import { useStore } from "./store";
import { hasSyncKey, setSyncKey, syncNow } from "./sync";

type Item = { kind: string; id: string; revision: number; deleted: boolean; contentHash: string | null; ciphertext: string | null; iv: string | null; seq: number };
let items = new Map<string, Item>();
let seq = 0;
let stop: (() => void) | undefined;
const asked: string[] = [];
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  items = new Map();
  asked.length = 0;
  location.hash = "#/";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname: path, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (path === "/v1/auth/login") return answer(200, { session: { token: `t-${body.email}` }, user: { id: `u_${body.email}`, email: body.email } });
    if (path === "/v1/auth/logout") return answer(200, {});
    asked.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/v1/sync") {
      const since = Number(searchParams.get("since"));
      return answer(200, { items: [...items.values()].filter((i) => i.seq > since), cursor: String(seq), hasMore: false });
    }
    const [, kind, id] = /items\/(\w+)\/(.+)$/.exec(path)!;
    const cur = items.get(`${kind}:${id}`);
    if (!init.method) return cur ? answer(200, { item: cur }) : answer(404, { error: { code: "not_found", message: "" } });
    if ((cur?.revision ?? 0) !== Number((init.headers as Record<string, string>)["If-Match"])) return answer(409, { error: { code: "conflict", message: "", details: { current: cur ?? null } } });
    const next: Item = { kind: kind!, id: id!, revision: (cur?.revision ?? 0) + 1, deleted: init.method === "DELETE", contentHash: body.contentHash ?? null, ciphertext: body.ciphertext ?? null, iv: body.iv ?? null, seq: ++seq };
    items.set(`${kind}:${id}`, next);
    return answer(200, { item: next });
  });
  await useStore.getState().init();
  await auth.login("x", "p");
});
afterEach(async () => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  setSyncKey(null);
  await useStore.getState().wipeLocalData();
  vi.unstubAllGlobals();
});

async function unlock(pass: string, remember: boolean) {
  const { sync } = useStore.getState().settings;
  const key = await deriveSyncKey(pass, sync.accountId!);
  const check = await keyCheck(key);
  await useStore.getState().updateSettings({ sync: { ...sync, enabled: true, keyCheck: check } });
  setSyncKey(key, { accountId: sync.accountId, keyCheck: check });
  if (remember) await rememberKey();
  return key;
}
/** A new start of the app: what was only in memory is gone. */
const restart = () => void ((syncSession.key = null), (syncSession.owner = undefined));
const save = (id: string, name: string) => useStore.getState().saveFlow({ ...(useStore.getState().flows.find((f) => f.id === id) ?? createFlow({ id, name })), name }, { snapshot: false });
const until = (ok: () => boolean) => vi.waitFor(() => { if (!ok()) throw new Error("not yet"); }, { timeout: 3000 });

test("nothing is sent on its own unless the device remembers the key", async () => {
  await unlock("passphrase one", false);
  restart();
  await save("f_1", "One");
  stop = startAutoSync();
  await new Promise((r) => setTimeout(r, 50));
  expect(asked).toEqual([]);
  expect(hasSyncKey()).toBe(false);
});

test("a remembered key cannot be read out, unlocks after a restart and goes with the account", async () => {
  await unlock("passphrase one", true);
  restart();
  expect(await recallKey()).toBe(true);
  await expect(crypto.subtle.exportKey("raw", syncSession.key!)).rejects.toThrow();
  await auth.logout();
  expect(await kv.get("sync:key")).toBeUndefined();
  // The same person again: the passphrase is asked for.
  await auth.login("x", "p");
  expect(await recallKey()).toBe(false);
  expect(hasSyncKey()).toBe(false);
});

test("a key that was remembered for another passphrase or account is dropped", async () => {
  await unlock("passphrase one", true);
  restart();
  const { sync } = useStore.getState().settings;
  await useStore.getState().updateSettings({ sync: { ...sync, keyCheck: "other" } });
  expect(await recallKey()).toBe(false);
  expect(await kv.get("sync:key")).toBeUndefined();
});

test("it syncs at the start and half a minute after a change, but not while an editor is open", async () => {
  await unlock("passphrase one", true);
  restart();
  await save("f_1", "One");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  stop = startAutoSync();
  await until(() => items.has("flow:f_1"));
  location.hash = "#/flows/f_1";
  await save("f_1", "One, changed");
  await vi.advanceTimersByTimeAsync(AFTER_CHANGE_MS + 1000);
  expect(items.get("flow:f_1")!.revision).toBe(1);
  location.hash = "#/flows";
  await vi.advanceTimersByTimeAsync(6000);
  await until(() => items.get("flow:f_1")!.revision === 2);
  // And then it is quiet: what a sync writes here is not a change that starts the next one for ever.
  await vi.advanceTimersByTimeAsync(3 * AFTER_CHANGE_MS);
  const n = asked.length;
  await vi.advanceTimersByTimeAsync(5 * AFTER_CHANGE_MS);
  expect(asked.length).toBe(n);
});

test("both versions stay when two devices changed the same flow, and the person is told", async () => {
  const key = await unlock("passphrase one", true);
  await save("f_1", "Base");
  await syncNow();
  const there = { ...useStore.getState().flows[0]!, name: "There" };
  const sealed = await seal(JSON.stringify(there), key);
  items.set("flow:f_1", { ...items.get("flow:f_1")!, revision: 2, contentHash: "0".repeat(64), ciphertext: sealed.data, iv: sealed.iv, seq: ++seq });
  await save("f_1", "Here");
  restart();
  stop = startAutoSync();
  await until(() => useStore.getState().toasts.some((x) => /two devices: 1/.test(x.text)));
  expect(useStore.getState().flows.map((f) => f.name).sort()).toEqual(["Here", "There (conflict)"]);
  expect(JSON.parse(await open({ iv: items.get("flow:f_1")!.iv!, data: items.get("flow:f_1")!.ciphertext! }, key)).name).toBe("Here");
});

test("a long wait is told in minutes", async () => {
  const { ApiError } = await import("./api");
  const limited = (retryAfterSeconds: number) => errorText(new ApiError(429, "rate_limited", "", { error: { details: { retryAfterSeconds } } }));
  expect(limited(30)).toContain("30 seconds");
  expect(limited(8640)).toContain("144 minutes");
});
