/**
 * End-to-end encrypted sync against /v1/sync. Each flow/profile is sealed on the device with the
 * sync key (derived from the user's passphrase) and uploaded as ciphertext + content hash. The
 * server orders writes with revisions (optimistic concurrency, If-Match). Conflicts never lose
 * data: the remote copy is kept as a "(conflict)" duplicate.
 */
import { InputProfileSchema, flowContentHash, newId, parseFlow, sha256Hex, stableStringify, type Flow, type InputProfile } from "@autoflow/core";
import { SYNC_STATE as STATE, dropForeignKey, keptFor, syncSession, type Kept } from "./account";
import { ACCOUNT_CHANGED, api, ApiError, getToken } from "./api";
import { open, seal } from "./crypto";
import { db, kv } from "./db";
import { useStore, type Settings } from "./store";
import { hasTrigger, startsHere } from "./triggers";
import { platform } from "../platform";
import { t } from "../i18n";

type Kind = "flow" | "profile";

interface RemoteItem {
  kind: Kind | "settings";
  id: string;
  revision: number;
  deleted: boolean;
  contentHash: string | null;
  ciphertext?: string | null;
  iv?: string | null;
}

interface SyncPage {
  items: RemoteItem[];
  cursor: string;
  hasMore: boolean;
}

/**
 * What this device last saw for each item: the server revision, and the hash of the local copy at that
 * moment (null: gone, or still to be uploaded). `newer`: the server holds a version that this app version
 * (the value) could not read — it is left alone until the app is updated.
 */
type SyncState = Record<string, { rev: number; hash: string | null; newer?: string }>;

/** The unlocked passphrase cannot decrypt what is already synced to this account. */
export class SyncKeyError extends Error {
  override name = "SyncKeyError";
}

/** `owner`: the account and fingerprint the key is for. */
export function setSyncKey(k: CryptoKey | null, owner?: { accountId?: string; keyCheck?: string }): void {
  syncSession.key = k;
  syncSession.owner = k ? owner : undefined;
}

export function hasSyncKey(): boolean {
  dropForeignKey(useStore.getState().settings.sync);
  return !!syncSession.key;
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  deleted: number;
  /** Items saved by a newer app version that this one cannot read: neither downloaded nor overwritten. */
  newer: number;
  /** Copies of other flows that arrived for the first time (see Flow.copyOf). */
  copies?: string[];
  /** Flows that start by themselves and arrived for the first time: switched off here. */
  armed?: string[];
  /** Items the server would not take (too large, storage full). They are tried again next time. */
  refused?: { name: string; error: ApiError }[];
}

/** The token this sync runs with. Another tab may sign in someone else meanwhile: nothing of this one goes there. */
let syncToken: string | undefined;

function accountChanged(): ApiError {
  // The page shows who is signed in now.
  window.dispatchEvent(new Event(ACCOUNT_CHANGED));
  return new ApiError(401, "unauthorized", "the account changed");
}

/** Asks again after the pause the server names: a large library has more items than requests allowed in a minute. */
async function call<T>(path: string, init?: Parameters<typeof api>[1]): Promise<T> {
  const session = syncSession.key;
  for (let n = 0; ; n++) {
    if (syncSession.key !== session || (await getToken()) !== syncToken) throw accountChanged();
    try {
      return await api<T>(path, init);
    } catch (e) {
      const wait = e instanceof ApiError && e.status === 429 ? (e.body as { error?: { details?: { retryAfterSeconds?: number } } })?.error?.details?.retryAfterSeconds : undefined;
      if (typeof wait !== "number" || wait > 60 || n >= 20) throw e;
      await new Promise((r) => setTimeout(r, Math.max(1, wait) * 1000 + Math.random() * 300));
    }
  }
}

/** How this sync treats keys. */
interface Keys {
  /** The account names its key (see KEY_ITEM) and it is this one: an item it does not open is from before "Start over". */
  named: boolean;
  /**
   * Someone started over since this device's last sync: every item is looked at again. That device may have been behind
   * this one, so where the two differ both versions are kept.
   */
  changed: boolean;
}

/**
 * After "Start over" the account holds this item, sealed with the new key. Items sealed before stay as they are, nothing
 * is deleted: a device that has them uploads them again once it is unlocked with the new passphrase. App versions before
 * 1.5.2 do not know the item.
 */
const KEY_ITEM = "/v1/sync/items/settings/synckey";

const opens = (item: RemoteItem, key: CryptoKey) => open({ iv: item.iv!, data: item.ciphertext! }, key).then(() => true, () => false);

async function getItem(path: string): Promise<RemoteItem | null> {
  try {
    const { item } = await call<{ item: RemoteItem }>(path);
    return item.deleted || !item.ciphertext || !item.iv ? null : item;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/**
 * A wrong passphrase must be noticed before anything is uploaded with it. The pull decrypts only what is new to this
 * device, often nothing: then the account ended up with items under two keys, which no device could read.
 */
let provenKey: CryptoKey | null = null; // the second question is asked once per unlock; another device can start over at any time

/** Returns the revision of the key item, 0 without one. */
async function proveKey(state: SyncState, key: CryptoKey): Promise<number> {
  const named = await getItem(KEY_ITEM);
  if (named) {
    if (!(await opens(named, key))) throw new SyncKeyError(t("sync.wrongKey"));
    return named.revision;
  }
  if (provenKey === key) return 0;
  const known = Object.entries(state).filter(([, v]) => v && v.rev > 0 && !v.newer);
  // Those that were there at the last sync first; the others may be deleted.
  known.sort(([, a], [, b]) => Number(a!.hash === null) - Number(b!.hash === null));
  for (const [id] of known.slice(0, 20)) {
    const item = await getItem(`/v1/sync/items/${id.replace(":", "/")}`);
    if (!item) continue;
    if (!(await opens(item, key))) throw new SyncKeyError(t("sync.wrongKey"));
    break;
  }
  provenKey = key;
  return 0;
}

/** "Start over": the account's key is this one from now on, and what is on this device is uploaded again with it. */
async function sealAnew(state: SyncState, report: SyncReport, key: CryptoKey, keyCheck: string): Promise<{ cursor: string; keyRev: number }> {
  let rev = 0;
  try {
    rev = (await call<{ item: RemoteItem }>(KEY_ITEM)).item.revision;
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  }
  const sealed = await seal("autoflow", key);
  // First: from here on every device notices the change.
  const { item } = await call<{ item: RemoteItem }>(KEY_ITEM, { method: "PUT", json: { ciphertext: sealed.data, iv: sealed.iv, contentHash: await sha256Hex(keyCheck) }, headers: { "If-Match": String(rev) } });
  let cursor = "0";
  const keys: Keys = { named: true, changed: true };
  for (;;) {
    const page = await call<SyncPage>(`/v1/sync?since=${encodeURIComponent(cursor)}`);
    for (const item of page.items) if (item.kind === "flow" || item.kind === "profile") await applyRemote(item, state, report, keys);
    cursor = page.cursor;
    if (!page.hasMore) break;
  }
  await switchOffArrived(report);
  await pushLocal(state, report, keyCheck, keys);
  return { cursor, keyRev: item.revision };
}

async function localHash(kind: Kind, value: Flow | InputProfile): Promise<string> {
  return kind === "flow" ? flowContentHash(value as Flow) : sha256Hex(stableStringify(value));
}

/** The same profile apart from its save time (a backup restored on two devices). */
export function sameProfile(a: InputProfile, b: InputProfile): boolean {
  return stableStringify({ ...a, updatedAt: "" }) === stableStringify({ ...b, updatedAt: "" });
}

/** Applies one remote item locally. Counts a conflict when both sides changed; local data is never lost. */
async function applyRemote(item: RemoteItem, state: SyncState, report: SyncReport, keys: Keys): Promise<void> {
  const key = `${item.kind}:${item.id}`;
  const st = useStore.getState();
  const known = state[key];
  const kind = item.kind as Kind;
  // Already applied by a sync that stopped later on (or asked for again after an update).
  const seen = !!known && !known.newer && known.rev === item.revision;
  if (seen && (!keys.changed || item.deleted)) return;
  const local = kind === "flow" ? st.flows.find((f) => f.id === item.id) : st.profiles.find((p) => p.id === item.id);
  // Local hash vs. what this device last synced: a mismatch (or no record at all) means it was edited here.
  const lh = local ? await localHash(kind, local) : undefined;
  if (item.deleted) {
    if (local && lh !== known?.hash) {
      // Edited here after another device deleted it: keep the local copy. With hash null the push step
      // below sees a mismatch and uploads it as a new revision on top of the tombstone.
      state[key] = { rev: item.revision, hash: null };
      report.conflicts++;
      return;
    }
    // Local-only delete: the server already holds the tombstone, so no DELETE goes back out.
    if (local) await (kind === "flow" ? st.deleteFlow(item.id, { remote: false }) : st.deleteProfile(item.id, { remote: false }));
    state[key] = { rev: item.revision, hash: null };
    report.deleted++;
    return;
  }
  if (!item.ciphertext || !item.iv) return;
  let plain: string;
  try {
    plain = await open({ iv: item.iv, data: item.ciphertext }, syncSession.key!);
  } catch {
    if (keys.named) {
      // From before "Start over": what is here is uploaded in its place; what is not stays for a device that has it.
      // One that this app version could not read is left to the device with the newer app.
      state[key] = known?.newer === __APP_VERSION__ ? { ...known, rev: item.revision } : { rev: item.revision, hash: null };
      return;
    }
    // AES-GCM refuses data sealed with another key: this passphrase is not the account's. Stop before
    // anything is pushed with it (other devices could not read those items) and say what is wrong,
    // instead of a bare "OperationError" on every sync.
    throw new SyncKeyError(t("sync.wrongKey"));
  }
  if (seen) return;
  let remote: Flow | InputProfile | undefined;
  if (kind === "flow") {
    const parsed = parseFlow(JSON.parse(plain));
    if (parsed.ok) remote = parsed.flow;
  } else {
    const r = InputProfileSchema.safeParse(JSON.parse(plain));
    if (r.success) remote = r.data;
  }
  if (!remote) {
    // Saved by a newer app version. The revision stays the old one, so nothing here can overwrite it.
    state[key] = { rev: known?.rev ?? 0, hash: known?.hash ?? null, newer: __APP_VERSION__ };
    return;
  }
  // Not the server's hash: another device may have uploaded the same content anew (see pushLocal).
  const rh = await localHash(kind, remote);
  if (known && known.hash === rh) {
    state[key] = { rev: item.revision, hash: rh };
    return;
  }
  const same = kind === "profile" && !!local && sameProfile(local as InputProfile, remote as InputProfile);
  if (local && (keys.changed || lh !== known?.hash) && lh !== rh && !same) {
    // Both sides changed: keep the remote copy as a "(conflict)" duplicate and the local version as is;
    // it will be uploaded on top of the server revision.
    const name = t("sync.conflictName", { name: remote.name });
    if (kind === "flow") {
      const copy = await st.saveFlow({ ...(remote as Flow), id: newId("f"), name: name.slice(0, 120), copyOf: item.id }, { snapshot: false });
      // The copy must not start firing on its own: with the original's schedule, everything ran twice.
      if (hasTrigger(copy)) {
        await useStore.getState().setTriggerPaused([copy.id], true);
        st.toast("info", t("import.copiesPaused"));
      }
    } else await st.saveProfile({ ...(remote as InputProfile), id: newId("p"), name: name.slice(0, 80), enabled: false });
    report.conflicts++;
    state[key] = { rev: item.revision, hash: keys.changed ? null : known?.hash ?? null };
    return;
  }
  if (kind === "flow") {
    // Folder and favourite are per-device (they are not part of the content hash): another device's
    // edit of the steps must not move the flow out of its folder here or drop its star.
    const mine = local as Flow | undefined;
    const merged: Flow = mine ? { ...(remote as Flow), folder: mine.folder, favorite: mine.favorite } : (remote as Flow);
    const saved = await st.saveFlow(merged, { snapshot: true, note: "sync" });
    if (hasTrigger(saved) && (!mine || !hasTrigger(mine) || !startsHere(mine, platform))) {
      if (saved.copyOf && !mine) (report.copies ??= []).push(saved.id);
      // The device it was made on runs it already, and its owner has not seen it here: a schedule for a PC began to run
      // on the phone, too. Later edits keep the switch as it is here.
      else if (startsHere(saved, platform)) {
        await st.setTriggerPaused([saved.id], true);
        (report.armed ??= []).push(saved.id);
      }
    }
    // The hash of what is stored here, not the server's: a profile gets a new save time, and fields only a
    // newer app knows are dropped. With the server's hash the item would look edited and go straight back up
    // (without those fields), and the two devices would hand it to each other on every sync.
    state[key] = { rev: item.revision, hash: await localHash(kind, saved) };
  } else {
    if (!same) await st.saveProfile(remote as InputProfile);
    const saved = useStore.getState().profiles.find((p) => p.id === item.id)!;
    state[key] = { rev: item.revision, hash: await localHash(kind, saved) };
    if (same) return;
  }
  report.downloaded++;
}

/** Copies and flows of other devices do not start by themselves here until somebody wants it. Says so once per sync. */
async function switchOffArrived(report: SyncReport): Promise<void> {
  const st = useStore.getState();
  const copies = (report.copies ?? []).filter((id) => st.flows.some((f) => f.id === id));
  if (copies.length) {
    await st.setTriggerPaused(copies, true);
    st.toast("info", t("import.copiesPaused"));
  }
  if (report.armed?.length) st.toast("info", t("sync.armedOff", { n: report.armed.length }));
}

let running: { key: CryptoKey; report: Promise<SyncReport> } | null = null;

/** The sync under way, if any (the account card shows it also when the page was left and opened again). */
export function runningSync(): Promise<SyncReport> | null {
  return running && running.key === syncSession.key ? running.report : null;
}

/**
 * One window at a time: each keeps its own copy of the library, and two that sync at once keep every conflict copy twice.
 * The turn is held a moment longer, until the other windows have read what changed (lib/tabs.ts).
 */
function alone<T>(work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work();
  return new Promise((resolve, reject) => {
    navigator.locks
      .request("af-sync", async () => {
        await work().then(resolve, reject);
        await new Promise((r) => setTimeout(r, 500));
      })
      .catch(reject);
  });
}

/** One sync at a time: asked for again, the one under way answers. Two in parallel uploaded everything twice. */
export function syncNow(): Promise<SyncReport> {
  const key = syncSession.key;
  if (running && running.key === key) return running.report;
  const before = running?.report.catch(() => undefined);
  const report = (before ? before.then(() => alone(syncOnce)) : alone(syncOnce)).finally(() => {
    if (running?.report === report) running = null;
  });
  if (key) running = { key, report };
  return report;
}

async function syncOnce(): Promise<SyncReport> {
  dropForeignKey((await kv.get<Settings>("settings"))?.sync ?? useStore.getState().settings.sync);
  const session = syncSession.key;
  if (!session) throw accountChanged();
  syncToken = await getToken();
  const report: SyncReport = { uploaded: 0, downloaded: 0, conflicts: 0, deleted: 0, newer: 0 };
  const state: SyncState = (await kv.get<SyncState>(STATE)) ?? {};
  let cursor = useStore.getState().settings.sync.cursor ?? "0";
  const { accountId, keyCheck, startOver } = useStore.getState().settings.sync;
  let { keyRev = 0 } = useStore.getState().settings.sync;
  let finished = false;
  // The app was updated since it met items it could not read: ask for everything again (known revisions are skipped).
  if (Object.values(state).some((v) => v?.newer && v.newer !== __APP_VERSION__)) cursor = "0";
  try {
    if (startOver && startOver === keyCheck) {
      ({ cursor, keyRev } = await sealAnew(state, report, session, keyCheck));
      finished = true;
      return report;
    }
    const rev = await proveKey(state, session);
    const keys: Keys = { named: rev > 0, changed: rev !== keyRev };
    if (keys.changed) cursor = "0";
    // 1. Pull everything that changed since our cursor.
    for (;;) {
      const page = await call<SyncPage>(`/v1/sync?since=${encodeURIComponent(cursor)}`);
      for (const item of page.items) if (item.kind === "flow" || item.kind === "profile") await applyRemote(item, state, report, keys);
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    await switchOffArrived(report);
    await pushLocal(state, report, keys.changed ? keyCheck : undefined, keys);
    keyRev = rev;
    finished = true;
    return report;
  } finally {
    // Also when the sync stopped half way (connection lost, server error): what was applied and uploaded so
    // far is recorded, or the next try would keep the same conflict copies again.
    report.newer = Object.values(state).filter((v) => v?.newer).length;
    // Deletes made while this sync ran wrote their tombstones straight to the stored state: keep them.
    await deleteQueue;
    const stored: SyncState = (await kv.get<SyncState>(STATE)) ?? {};
    for (const [key, v] of Object.entries(stored)) if (v && v.hash === null && state[key] && v.rev > state[key]!.rev) state[key] = v;
    // Signed out meanwhile: this account's position must not reach the next one.
    if (syncSession.key === session) {
      await kv.set(STATE, state);
      const now = useStore.getState().settings.sync;
      const done = finished ? { lastSyncAt: Date.now(), startOver: undefined } : {};
      await useStore.getState().updateSettings({ sync: { ...now, cursor, keyRev, ...done } });
    } else if (accountId) {
      // Signed out meanwhile: what got through is noted for the account's return.
      const kept = await kv.get<Kept>(keptFor(accountId));
      if (kept) await kv.set(keptFor(accountId), { ...kept, state: { ...kept.state, ...state } });
    }
  }
}

/**
 * Uploads local changes and deletes. Throws at the end when the plan does not allow uploads. `anew`: fingerprint of a
 * new key. The content may be what the server has already; versions before 1.5.2 take an equal hash for "nothing new"
 * and would go on with the old key, so it is another one.
 */
async function pushLocal(state: SyncState, report: SyncReport, anew?: string, keys: Keys = { named: true, changed: false }): Promise<void> {
  const sealKey = syncSession.key!; // signing out must not turn this into the device key
  // 2. Push local changes with the last known server revision.
  const push = async (kind: Kind, id: string, value: Flow | InputProfile, retries = 2): Promise<void> => {
    const key = `${kind}:${id}`;
    const hash = await localHash(kind, value);
    const known = state[key];
    if (known && (known.hash === hash || known.newer)) return;
    const sealed = await seal(JSON.stringify(value), sealKey);
    try {
      const r = await call<{ item: RemoteItem }>(`/v1/sync/items/${kind}/${encodeURIComponent(id)}`, {
        method: "PUT",
        json: { ciphertext: sealed.data, iv: sealed.iv, contentHash: anew ? await sha256Hex(hash + anew) : hash },
        headers: { "If-Match": String(known?.rev ?? 0) },
      });
      state[key] = { rev: r.item.revision, hash };
      report.uploaded++;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || retries < 1) throw e;
      const current = (e.body as { error?: { details?: { current?: RemoteItem | null } } })?.error?.details?.current;
      if (current) {
        await applyRemote(current, state, report, keys);
        const latest = kind === "flow" ? useStore.getState().flows.find((f) => f.id === id) : useStore.getState().profiles.find((p) => p.id === id);
        if (latest) await push(kind, id, latest, retries - 1);
      }
    }
  };
  // Business use without a plan (after the free period) pauses uploads only: what was pulled above
  // is still recorded, and the caller gets the 402 to explain why nothing went up.
  let paused: ApiError | null = null;
  // One item the server will not take (too large, storage full) must not hold back the others, the
  // deletes below (which free space) or the record of what was pulled: it is reported at the end.
  const pushOne = async (kind: Kind, value: Flow | InputProfile): Promise<void> => {
    try {
      await push(kind, value.id, value);
    } catch (e) {
      if (!(e instanceof ApiError && (e.status === 413 || e.code === "payload_too_large" || e.code === "quota_exceeded"))) throw e;
      (report.refused ??= []).push({ name: value.name, error: e });
    }
  };
  try {
    for (const f of useStore.getState().flows) await pushOne("flow", f);
    for (const p of useStore.getState().profiles) await pushOne("profile", p);
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "business_plan_required")) throw e;
    paused = e;
  }

  // 3. Deletes that never reached the server: made while sync was locked (the key lives in memory only,
  // so that is every fresh start) or when the DELETE itself failed. A recorded hash with no local item
  // means "synced once, gone here". Flows that are stored but could not be loaded are not deletes.
  if (!paused) {
    const s = useStore.getState();
    const present = new Set<string>([...s.flows.map((f) => `flow:${f.id}`), ...s.unreadable.map((u) => `flow:${u.id}`), ...s.profiles.map((p) => `profile:${p.id}`)]);
    for (const [key, known] of Object.entries(state)) {
      if (!known || known.hash === null || known.newer || present.has(key)) continue;
      const cut = key.indexOf(":");
      const kind = key.slice(0, cut);
      if (kind !== "flow" && kind !== "profile") continue;
      // Still stored, only not readable by this version (saved by a tab with a newer one): not a delete.
      if ((await db.get(kind === "flow" ? "flows" : "profiles", key.slice(cut + 1))) !== undefined) continue;
      try {
        const r = await call<{ item: RemoteItem }>(`/v1/sync/items/${kind}/${encodeURIComponent(key.slice(cut + 1))}`, { method: "DELETE", headers: { "If-Match": String(known.rev) } });
        state[key] = { rev: r.item.revision, hash: null };
        report.deleted++;
      } catch (e) {
        // 409: another device changed it meanwhile — the next pull brings that version back. 404: never uploaded.
        if (e instanceof ApiError && e.status === 404) state[key] = { rev: known.rev, hash: null };
        else if (!(e instanceof ApiError)) throw e;
      }
    }
  }

  if (paused) throw paused;
}

/** One delete at a time: each one reads the stored state, calls the server and writes the state back. */
let deleteQueue: Promise<void> = Promise.resolve();

/**
 * Tombstones an item on the server after a local delete. Deletes are queued: a bulk delete used to start
 * them all at once, each wrote back its own stale copy of the state and only the last tombstone survived —
 * after "Undo" the next sync then deleted the restored flows again.
 * While sync is locked nothing is sent; `syncNow` step 3 sends it later.
 */
export function deleteRemote(kind: Kind, id: string): Promise<void> {
  const job = deleteQueue.then(async () => {
    dropForeignKey((await kv.get<Settings>("settings"))?.sync ?? useStore.getState().settings.sync);
    if (!syncSession.key) return;
    const key = `${kind}:${id}`;
    const known = ((await kv.get<SyncState>(STATE)) ?? {})[key];
    if (!known || known.hash === null) return;
    try {
      const r = await api<{ item: RemoteItem }>(`/v1/sync/items/${kind}/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "If-Match": String(known.rev) } });
      // Read again: another delete or a sync may have written while the request was in flight.
      const state: SyncState = (await kv.get<SyncState>(STATE)) ?? {};
      state[key] = { rev: r.item.revision, hash: null };
      await kv.set(STATE, state);
    } catch {
      /* syncNow step 3 sends it again */
    }
  });
  deleteQueue = job.catch(() => undefined);
  return job;
}
