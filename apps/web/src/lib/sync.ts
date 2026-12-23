/**
 * End-to-end encrypted sync against /v1/sync. Each flow/profile is sealed on the device with the
 * sync key (derived from the user's passphrase) and uploaded as ciphertext + content hash. The
 * server orders writes with revisions (optimistic concurrency, If-Match). Conflicts never lose
 * data: the remote copy is kept as a "(conflict)" duplicate.
 */
import { InputProfileSchema, flowContentHash, newId, parseFlow, sha256Hex, stableStringify, type Flow, type InputProfile } from "@autoflow/core";
import { api, ApiError } from "./api";
import { open, seal } from "./crypto";
import { db, kv } from "./db";
import { useStore } from "./store";
import { hasTrigger } from "./triggers";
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

let syncKey: CryptoKey | null = null;

/** The unlocked passphrase cannot decrypt what is already synced to this account. */
export class SyncKeyError extends Error {
  override name = "SyncKeyError";
}

export function setSyncKey(k: CryptoKey | null): void {
  syncKey = k;
}

export function hasSyncKey(): boolean {
  return !!syncKey;
}

const STATE = "sync:state";

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  deleted: number;
  /** Items saved by a newer app version that this one cannot read: neither downloaded nor overwritten. */
  newer: number;
  /** Copies of other flows that arrived for the first time (see Flow.copyOf). */
  copies?: string[];
}

async function localHash(kind: Kind, value: Flow | InputProfile): Promise<string> {
  return kind === "flow" ? flowContentHash(value as Flow) : sha256Hex(stableStringify(value));
}

/** The same profile apart from its save time (a backup restored on two devices). */
export function sameProfile(a: InputProfile, b: InputProfile): boolean {
  return stableStringify({ ...a, updatedAt: "" }) === stableStringify({ ...b, updatedAt: "" });
}

/** Applies one remote item locally. Counts a conflict when both sides changed; local data is never lost. */
async function applyRemote(item: RemoteItem, state: SyncState, report: SyncReport): Promise<void> {
  const key = `${item.kind}:${item.id}`;
  const st = useStore.getState();
  const known = state[key];
  const kind = item.kind as Kind;
  // Already applied by a sync that stopped later on (or asked for again after an update).
  if (known && !known.newer && known.rev === item.revision) return;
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
  if (known && known.hash === item.contentHash) {
    state[key] = { rev: item.revision, hash: item.contentHash };
    return;
  }
  let plain: string;
  try {
    plain = await open({ iv: item.iv, data: item.ciphertext }, syncKey!);
  } catch {
    // AES-GCM refuses data sealed with another key: this passphrase is not the account's. Stop before
    // anything is pushed with it (other devices could not read those items) and say what is wrong,
    // instead of a bare "OperationError" on every sync.
    throw new SyncKeyError(t("sync.wrongKey"));
  }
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
  const same = kind === "profile" && !!local && sameProfile(local as InputProfile, remote as InputProfile);
  if (local && lh !== known?.hash && lh !== item.contentHash && !same) {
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
    state[key] = { rev: item.revision, hash: known?.hash ?? null };
    return;
  }
  if (kind === "flow") {
    // Folder and favourite are per-device (they are not part of the content hash): another device's
    // edit of the steps must not move the flow out of its folder here or drop its star.
    const mine = local as Flow | undefined;
    const merged: Flow = mine ? { ...(remote as Flow), folder: mine.folder, favorite: mine.favorite } : (remote as Flow);
    const saved = await st.saveFlow(merged, { snapshot: true, note: "sync" });
    if (!mine && saved.copyOf && hasTrigger(saved)) (report.copies ??= []).push(saved.id);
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

let running: { key: CryptoKey; report: Promise<SyncReport> } | null = null;

/** The sync under way, if any (the account card shows it also when the page was left and opened again). */
export function runningSync(): Promise<SyncReport> | null {
  return running && running.key === syncKey ? running.report : null;
}

/** One sync at a time: asked for again, the one under way answers. Two in parallel uploaded everything twice. */
export function syncNow(): Promise<SyncReport> {
  const key = syncKey;
  if (running && running.key === key) return running.report;
  const before = running?.report.catch(() => undefined);
  const report = (before ? before.then(syncOnce) : syncOnce()).finally(() => {
    if (running?.report === report) running = null;
  });
  if (key) running = { key, report };
  return report;
}

async function syncOnce(): Promise<SyncReport> {
  if (!syncKey) throw new Error("sync key not unlocked");
  const session = syncKey;
  const report: SyncReport = { uploaded: 0, downloaded: 0, conflicts: 0, deleted: 0, newer: 0 };
  const state: SyncState = (await kv.get<SyncState>(STATE)) ?? {};
  let cursor = useStore.getState().settings.sync.cursor ?? "0";
  // The app was updated since it met items it could not read: ask for everything again (known revisions are skipped).
  if (Object.values(state).some((v) => v?.newer && v.newer !== __APP_VERSION__)) cursor = "0";
  try {
    // 1. Pull everything that changed since our cursor.
    for (;;) {
      const page = await api<SyncPage>(`/v1/sync?since=${encodeURIComponent(cursor)}`);
      for (const item of page.items) if (item.kind === "flow" || item.kind === "profile") await applyRemote(item, state, report);
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    // Another device kept a flow twice: its copy is no second schedule here either (unless the original is gone).
    const have = new Map(useStore.getState().flows.map((f) => [f.id, f]));
    const copies = (report.copies ?? []).filter((x) => have.has(have.get(x)?.copyOf ?? ""));
    if (copies.length) {
      await useStore.getState().setTriggerPaused(copies, true);
      useStore.getState().toast("info", t("import.copiesPaused"));
    }
    await pushLocal(state, report);
  } finally {
    // Also when the sync stopped half way (connection lost, server error): what was applied and uploaded so
    // far is recorded, or the next try would keep the same conflict copies again.
    report.newer = Object.values(state).filter((v) => v?.newer).length;
    // Deletes made while this sync ran wrote their tombstones straight to the stored state: keep them.
    await deleteQueue;
    const stored: SyncState = (await kv.get<SyncState>(STATE)) ?? {};
    for (const [key, v] of Object.entries(stored)) if (v && v.hash === null && state[key] && v.rev > state[key]!.rev) state[key] = v;
    // Signed out meanwhile: this account's position must not reach the next one.
    if (syncKey === session) {
      await kv.set(STATE, state);
      await useStore.getState().updateSettings({ sync: { ...useStore.getState().settings.sync, cursor } });
    }
  }
  if (syncKey === session) await useStore.getState().updateSettings({ sync: { ...useStore.getState().settings.sync, lastSyncAt: Date.now() } });
  return report;
}

/** Uploads local changes and deletes. Throws at the end when the plan or the server refused some of them. */
async function pushLocal(state: SyncState, report: SyncReport): Promise<void> {
  const sealKey = syncKey!; // signing out must not turn this into the device key
  // 2. Push local changes with the last known server revision.
  const push = async (kind: Kind, id: string, value: Flow | InputProfile, retries = 2): Promise<void> => {
    const key = `${kind}:${id}`;
    const hash = await localHash(kind, value);
    const known = state[key];
    if (known && (known.hash === hash || known.newer)) return;
    const sealed = await seal(JSON.stringify(value), sealKey);
    try {
      const r = await api<{ item: RemoteItem }>(`/v1/sync/items/${kind}/${encodeURIComponent(id)}`, {
        method: "PUT",
        json: { ciphertext: sealed.data, iv: sealed.iv, contentHash: hash },
        headers: { "If-Match": String(known?.rev ?? 0) },
      });
      state[key] = { rev: r.item.revision, hash };
      report.uploaded++;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || retries < 1) throw e;
      const current = (e.body as { error?: { details?: { current?: RemoteItem | null } } })?.error?.details?.current;
      if (current) {
        await applyRemote(current, state, report);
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
  let refused = null as ApiError | null;
  const pushOne = async (kind: Kind, value: Flow | InputProfile): Promise<void> => {
    try {
      await push(kind, value.id, value);
    } catch (e) {
      if (!(e instanceof ApiError && (e.status === 413 || e.code === "payload_too_large" || e.code === "quota_exceeded"))) throw e;
      refused ??= e;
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
        const r = await api<{ item: RemoteItem }>(`/v1/sync/items/${kind}/${encodeURIComponent(key.slice(cut + 1))}`, { method: "DELETE", headers: { "If-Match": String(known.rev) } });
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
  if (refused) throw refused;
}

/** Forgets what this device synced (revisions/hashes). Called when the session ends so another account starts clean. */
export async function resetSyncState(): Promise<void> {
  syncKey = null;
  await kv.del(STATE);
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
    if (!syncKey) return;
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
