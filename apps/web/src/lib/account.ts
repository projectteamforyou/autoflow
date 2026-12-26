/**
 * Which account this device syncs with. Revisions, position and passphrase fingerprint belong to one account: every
 * way of signing in or out (Settings, /business, /admin, a session that ended) goes through here, so that nothing of
 * one account reaches another. They are kept for the account's return: without them each flow edited while signed
 * out came back twice, and a deleted one returned.
 */
import type { User } from "./api";
import { kv } from "./db";
import { useStore, type Settings } from "./store";

/** The sync key of this session, and whose it is. It lives in the memory of this tab only. */
export const syncSession: { key: CryptoKey | null; owner?: { accountId?: string; keyCheck?: string } } = { key: null };

/** Another tab may have signed in someone else, or chosen another passphrase: then this tab's key is over. */
export function dropForeignKey(sync: Settings["sync"] | undefined): void {
  const { owner } = syncSession;
  if (owner && (owner.accountId !== sync?.accountId || owner.keyCheck !== sync?.keyCheck)) syncSession.key = null;
}

/**
 * "Remember on this device": the key itself, not the passphrase, and one the browser hands to nobody (not extractable).
 * It is of use only to the account and passphrase it was made for, and goes when that account leaves.
 */
const REMEMBERED = "sync:key";
type Remembered = { key: CryptoKey; accountId: string; keyCheck: string };

export async function rememberKey(): Promise<void> {
  const { key, owner } = syncSession;
  if (key && owner?.accountId && owner.keyCheck) await kv.set(REMEMBERED, { key, accountId: owner.accountId, keyCheck: owner.keyCheck } satisfies Remembered);
}

export async function forgetKey(): Promise<void> {
  await kv.del(REMEMBERED);
}

/** Unlocks sync with the remembered key. False when this device remembers none for the account that is signed in. */
export async function recallKey(): Promise<boolean> {
  const kept = await kv.get<Remembered>(REMEMBERED);
  if (!kept) return false;
  const { sync } = useStore.getState().settings;
  if (kept.accountId !== sync.accountId || kept.keyCheck !== sync.keyCheck) {
    await forgetKey();
    return false;
  }
  if (!syncSession.key) {
    syncSession.key = kept.key;
    syncSession.owner = { accountId: kept.accountId, keyCheck: kept.keyCheck };
  }
  return true;
}

export const SYNC_STATE = "sync:state";
/** The account that was signed in last. */
const LAST = "sync:last";
export const keptFor = (accountId: string) => `${SYNC_STATE}:${accountId}`;
export type Kept = { state: Record<string, { rev: number; hash: string | null } | undefined>; sync: Settings["sync"] };

/** Signed out, or the session ended. `forget`: nothing is kept (the account was deleted, or it is not known whose it is). */
export async function leaveAccount(forget = false): Promise<void> {
  syncSession.key = null;
  await forgetKey();
  const { sync } = useStore.getState().settings;
  const state = await kv.get<Kept["state"]>(SYNC_STATE);
  if (sync.accountId) {
    if (forget) await kv.del(keptFor(sync.accountId));
    else await kv.set(keptFor(sync.accountId), { state: state ?? {}, sync } satisfies Kept);
  }
  await kv.del(SYNC_STATE);
  if (sync.accountId || sync.enabled || sync.cursor) await useStore.getState().updateSettings({ sync: { enabled: false } });
}

export async function enterAccount(user: User): Promise<void> {
  const { sync } = useStore.getState().settings;
  if (sync.accountId === user.id) {
    if (sync.email !== user.email) await useStore.getState().updateSettings({ sync: { ...sync, email: user.email } });
    return;
  }
  await leaveAccount();
  const kept = await kv.get<Kept>(keptFor(user.id));
  const last = await kv.get<string>(LAST);
  if (kept) {
    // What someone else removed here in the meantime is no delete of this account: it is downloaded again.
    if (last && last !== user.id) {
      const { flows, profiles } = useStore.getState();
      const here = new Set([...flows.map((f) => `flow:${f.id}`), ...profiles.map((p) => `profile:${p.id}`)]);
      for (const key of Object.keys(kept.state)) if (!here.has(key)) delete kept.state[key];
      kept.sync = { ...kept.sync, cursor: "0" };
    }
    await kv.set(SYNC_STATE, kept.state);
    await kv.del(keptFor(user.id));
  }
  await kv.set(LAST, user.id);
  await useStore.getState().updateSettings({ sync: { ...(kept?.sync ?? { enabled: false }), accountId: user.id, email: user.email } });
}
