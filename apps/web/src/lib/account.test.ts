/**
 * Accounts and passphrases on one device: nothing of one account may reach another, coming back is no conflict, and no
 * account ends up with items under two keys. Only fetch is replaced, by a small server with accounts.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow } from "@autoflow/core";
import { api, auth, getToken } from "./api";
import { deriveSyncKey, keyCheck, open } from "./crypto";
import { db, kv } from "./db";
import { useStore } from "./store";
import { SyncKeyError, hasSyncKey, setSyncKey, syncNow } from "./sync";

type Item = { kind: string; id: string; revision: number; deleted: boolean; contentHash: string | null; ciphertext: string | null; iv: string | null; seq: number };
let items: Record<string, Map<string, Item>> = {};
let ended = new Set<string>();
let seq = 0;
let logins = 0;
let busy = 0;
const writes: string[] = [];

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const refuse = (status: number, code: string, details?: unknown) => answer(status, { error: { code, message: code, details } });

beforeEach(async () => {
  items = {};
  ended = new Set();
  writes.length = 0;
  busy = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname: path, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (path === "/v1/auth/login") return answer(200, { session: { token: `${body.email}#${++logins}` }, user: { id: `u_${body.email}`, email: body.email } });
    if (path === "/v1/auth/logout") return answer(200, {});
    const token = /^Bearer (.+)$/.exec((init.headers as Record<string, string>).Authorization ?? "")?.[1];
    if (!token || ended.has(token)) return refuse(401, "unauthorized");
    const email = token.split("#")[0]!;
    if (path === "/v1/me") return answer(200, { user: { id: `u_${email}`, email } });
    const mine = (items[email] ??= new Map());
    if (path === "/v1/sync") {
      const since = Number(searchParams.get("since"));
      return answer(200, { items: [...mine.values()].filter((i) => i.seq > since).sort((a, b) => a.seq - b.seq), cursor: String(Math.max(since, ...[...mine.values()].map((i) => i.seq))), hasMore: false });
    }
    const [, kind, id] = /items\/(\w+)\/(.+)$/.exec(path)!;
    const cur = mine.get(`${kind}:${id}`);
    if (!init.method || init.method === "GET") return cur ? answer(200, { item: cur }) : refuse(404, "not_found");
    if (busy-- > 0) return refuse(429, "rate_limited", { retryAfterSeconds: 0 });
    if ((cur?.revision ?? 0) !== Number((init.headers as Record<string, string>)["If-Match"])) return refuse(409, "conflict", { current: cur ?? null });
    const next: Item = { kind: kind!, id: id!, revision: (cur?.revision ?? 0) + 1, deleted: init.method === "DELETE", contentHash: body.contentHash ?? null, ciphertext: body.ciphertext ?? null, iv: body.iv ?? null, seq: ++seq };
    mine.set(`${kind}:${id}`, next);
    writes.push(`${init.method} ${email} ${id}`);
    return answer(200, { item: next });
  });
  await useStore.getState().init();
});
afterEach(async () => {
  setSyncKey(null);
  await useStore.getState().wipeLocalData();
  vi.unstubAllGlobals();
});

const sync = () => useStore.getState().settings.sync;
const save = (id: string, name: string) => useStore.getState().saveFlow({ ...(useStore.getState().flows.find((f) => f.id === id) ?? createFlow({ id, name })), name }, { snapshot: false });
const names = () => useStore.getState().flows.map((f) => f.name).sort();
/** What Settings does for "Unlock sync". */
async function unlock(pass: string) {
  const key = await deriveSyncKey(pass, sync().accountId!);
  const now = sync();
  const check = await keyCheck(key);
  await useStore.getState().updateSettings({ sync: { ...now, enabled: true, keyCheck: check } });
  setSyncKey(key, { accountId: now.accountId, keyCheck: check });
  return key;
}
const opens = async (i: Item, key: CryptoKey) => open({ iv: i.iv!, data: i.ciphertext! }, key).then(() => true, () => false);

test("another account starts clean, and the first one goes on where it was", async () => {
  await auth.login("x", "p");
  await unlock("passphrase one");
  await save("f_1", "One");
  await save("f_2", "Two");
  await save("f_3", "Three");
  await syncNow();
  ended.add((await getToken())!);
  // The session ended elsewhere; someone signs in on /business, which knows nothing of sync.
  await auth.login("y", "p");
  expect(hasSyncKey()).toBe(false);
  expect(sync()).toEqual({ enabled: false, accountId: "u_y", email: "y" });
  expect(await kv.get("sync:state")).toBeUndefined();
  await auth.logout();
  await auth.login("x", "p");
  await auth.logout();
  await save("f_1", "One, edited");
  await useStore.getState().deleteFlow("f_2");

  await auth.login("x", "p");
  await unlock("passphrase one");
  writes.length = 0;
  expect(await syncNow()).toMatchObject({ conflicts: 0, uploaded: 1, deleted: 1 });
  expect(names()).toEqual(["One, edited", "Three"]);
  expect(writes.sort()).toEqual(["DELETE x f_2", "PUT x f_1"]);
});

test("a session that ended is noticed by any request, and the pages are told", async () => {
  await auth.login("x", "p");
  await unlock("passphrase one");
  const told = vi.fn();
  window.addEventListener("af:account", told);
  ended.add((await getToken())!);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(told).toHaveBeenCalledTimes(1);
  expect(await getToken()).toBeUndefined();
  expect(hasSyncKey()).toBe(false);
  expect(sync()).toEqual({ enabled: false });
  await expect(api("/v1/sync?since=0")).rejects.toMatchObject({ status: 401 });
  expect(told).toHaveBeenCalledTimes(1);
  window.removeEventListener("af:account", told);
});

test("a wrong passphrase uploads nothing, also when there is nothing new to download", async () => {
  await auth.login("x", "p");
  await unlock("passphrase one");
  await save("f_1", "One");
  await syncNow();
  await unlock("passphrase two");
  await save("f_1", "One, edited");
  writes.length = 0;
  await expect(syncNow()).rejects.toBeInstanceOf(SyncKeyError);
  expect(writes).toEqual([]);
  await unlock("passphrase one");
  expect(await syncNow()).toMatchObject({ uploaded: 1, conflicts: 0 });
});

/** What a device holds, to be another device for a while. */
const pack = async () => ({ state: await kv.get("sync:state"), sync: sync(), flows: useStore.getState().flows });
async function become(d: Awaited<ReturnType<typeof pack>>) {
  setSyncKey(null);
  await db.clear("flows");
  for (const f of d.flows) await db.put("flows", f);
  await kv.set("sync:state", d.state);
  await useStore.getState().init();
  await useStore.getState().updateSettings({ sync: d.sync });
}
const live = () => [...items.x!.values()].filter((i) => !i.deleted && i.kind === "flow");
const withThree = async () => {
  await auth.login("x", "p");
  await unlock("passphrase one");
  for (const n of [1, 2, 3]) await save(`f_${n}`, `Flow ${n}`);
  await syncNow();
};
/** This device without the third flow, as if it had never got it. */
async function forgetThird() {
  await useStore.getState().deleteFlow("f_3", { remote: false });
  const state = (await kv.get<Record<string, unknown>>("sync:state"))!;
  delete state["flow:f_3"];
  await kv.set("sync:state", state);
}
async function startOver(pass: string) {
  const key = await unlock(pass);
  await expect(syncNow()).rejects.toBeInstanceOf(SyncKeyError);
  await useStore.getState().updateSettings({ sync: { ...sync(), startOver: sync().keyCheck } });
  await syncNow();
  expect(sync().startOver).toBeUndefined();
  return key;
}

test("starting over deletes nothing, and the other device brings what only it has", async () => {
  await withThree();
  const other = await pack();
  await forgetThird();
  const key = await startOver("passphrase two");
  await save("f_1", "Flow 1, later");
  expect(await syncNow()).toMatchObject({ uploaded: 1, downloaded: 0, deleted: 0, conflicts: 0 });
  expect(live().map((i) => i.id).sort()).toEqual(["f_1", "f_2", "f_3"]);
  const first = await pack();

  // The other device is still unlocked with the old passphrase and has an edit of its own: nothing goes up.
  await become(other);
  await unlock("passphrase one");
  await save("f_2", "Flow 2, there");
  writes.length = 0;
  await expect(syncNow()).rejects.toBeInstanceOf(SyncKeyError);
  expect(writes).toEqual([]);
  expect(names()).toEqual(["Flow 1", "Flow 2, there", "Flow 3"]);
  // As Settings leaves it after a wrong passphrase.
  await useStore.getState().updateSettings({ sync: { ...sync(), keyCheck: undefined } });
  await unlock("passphrase two");
  // The device that started over may have been behind this one: what differs is kept from both.
  expect(await syncNow()).toMatchObject({ conflicts: 1 });
  const both = ["Flow 1", "Flow 1, later (conflict)", "Flow 2, there", "Flow 3"];
  expect(names()).toEqual(both);
  for (const i of live()) expect(await opens(i, key)).toBe(true);

  await become(first);
  await unlock("passphrase two");
  await syncNow();
  expect(names()).toEqual(both);
  expect(await syncNow()).toMatchObject({ uploaded: 0, downloaded: 0 });
});

test("a new device reads what is under the new key and passes over the rest", async () => {
  await withThree();
  await forgetThird();
  await startOver("passphrase two");
  await become({ state: undefined, sync: { enabled: false, accountId: "u_x", email: "x" }, flows: [] });
  await unlock("passphrase one");
  await expect(syncNow()).rejects.toBeInstanceOf(SyncKeyError);
  await useStore.getState().updateSettings({ sync: { ...sync(), keyCheck: undefined } });
  await unlock("passphrase two");
  expect(await syncNow()).toMatchObject({ downloaded: 2, uploaded: 0, conflicts: 0 });
  expect(names()).toEqual(["Flow 1", "Flow 2"]);
});

test("a device that knew the account before 1.5.2 checks everything once", async () => {
  await withThree();
  const { keyRev: _, keyCheck: __, ...old } = sync();
  await useStore.getState().updateSettings({ sync: old });
  await unlock("a wrong passphrase");
  await expect(syncNow()).rejects.toBeInstanceOf(SyncKeyError);
  await useStore.getState().updateSettings({ sync: old });
  await unlock("passphrase one");
  expect(await syncNow()).toMatchObject({ uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0 });
});

test("what another account removed on this device stays in the account of the first", async () => {
  await withThree();
  await auth.logout();
  await auth.login("y", "p");
  await useStore.getState().deleteFlow("f_1");
  await auth.logout();
  await auth.login("x", "p");
  await unlock("passphrase one");
  expect(await syncNow()).toMatchObject({ deleted: 0, downloaded: 1 });
  expect(names()).toEqual(["Flow 1", "Flow 2", "Flow 3"]);
});

test("another tab signs in someone else, or changes the passphrase: this tab's key is over", async () => {
  await withThree();
  const key = await deriveSyncKey("passphrase one", "u_x");
  await save("f_1", "Edited");
  // The other tab: its settings and token arrive here, this tab's memory still has the key of x.
  await auth.login("y", "p");
  setSyncKey(key, { accountId: "u_x", keyCheck: await keyCheck(key) });
  writes.length = 0;
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(writes).toEqual([]);
  setSyncKey(key, { accountId: "u_x", keyCheck: await keyCheck(key) });
  expect(hasSyncKey()).toBe(false);
});

test("asked to slow down, a sync waits and goes on", async () => {
  await auth.login("x", "p");
  await unlock("passphrase one");
  await save("f_1", "One");
  await save("f_2", "Two");
  busy = 2;
  expect(await syncNow()).toMatchObject({ uploaded: 2 });
}, 15_000);
