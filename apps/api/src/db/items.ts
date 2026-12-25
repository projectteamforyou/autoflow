/** Encrypted sync items. Callers must hold the user's row lock for writes (see services/sync). */
import type { Db } from "./client.js";

export const ITEM_KINDS = ["flow", "profile", "settings"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface SyncItem {
  kind: ItemKind;
  id: string;
  revision: number;
  deleted: boolean;
  ciphertext: string | null;
  iv: string | null;
  contentHash: string | null;
  sizeBytes: number;
  /** Server sequence (bigint as decimal string). */
  seq: string;
  deviceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ItemRow {
  kind: ItemKind;
  item_id: string;
  revision: number;
  deleted: boolean;
  ciphertext: string | null;
  iv: string | null;
  content_hash: string | null;
  size_bytes: number;
  seq: string;
  device_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const mapItem = (r: ItemRow): SyncItem => ({
  kind: r.kind,
  id: r.item_id,
  revision: r.revision,
  deleted: r.deleted,
  ciphertext: r.ciphertext,
  iv: r.iv,
  contentHash: r.content_hash,
  sizeBytes: r.size_bytes,
  seq: String(r.seq),
  deviceId: r.device_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function getItem(db: Db, userId: string, kind: ItemKind, itemId: string): Promise<SyncItem | null> {
  const rows = await db<ItemRow[]>`SELECT * FROM items WHERE user_id = ${userId} AND kind = ${kind} AND item_id = ${itemId}`;
  return rows[0] ? mapItem(rows[0]) : null;
}

/** Columns of an item without its payload: a write must not haul up to 2.7 MB of old and new ciphertext back. */
const META = ["kind", "item_id", "revision", "deleted", "content_hash", "size_bytes", "seq", "device_id", "created_at", "updated_at"] as const;
type MetaRow = Omit<ItemRow, "ciphertext" | "iv">;
const mapMeta = (r: MetaRow): SyncItem => mapItem({ ...r, ciphertext: null, iv: null });

/** What a write needs to decide: the user's quota usage and the current state of one item, in one scan. */
export async function usageAndItem(db: Db, userId: string, kind: ItemKind, itemId: string): Promise<{ items: number; bytes: number; current: { revision: number; deleted: boolean; sizeBytes: number } | null }> {
  const [r] = await db<{ items: number; bytes: string; revision: number | null; deleted: boolean | null; size_bytes: number | null }[]>`
    SELECT count(*) FILTER (WHERE NOT deleted)::int AS items, COALESCE(sum(size_bytes), 0)::bigint AS bytes,
           max(revision) FILTER (WHERE kind = ${kind} AND item_id = ${itemId}) AS revision,
           bool_or(deleted) FILTER (WHERE kind = ${kind} AND item_id = ${itemId}) AS deleted,
           max(size_bytes) FILTER (WHERE kind = ${kind} AND item_id = ${itemId}) AS size_bytes
    FROM items WHERE user_id = ${userId}`;
  return { items: r!.items, bytes: Number(r!.bytes), current: r!.revision === null ? null : { revision: r!.revision, deleted: r!.deleted!, sizeBytes: r!.size_bytes! } };
}

export async function usage(db: Db, userId: string): Promise<{ items: number; bytes: number }> {
  const [r] = await db<{ items: number; bytes: string }[]>`
    SELECT count(*) FILTER (WHERE NOT deleted)::int AS items, COALESCE(sum(size_bytes), 0)::bigint AS bytes
    FROM items WHERE user_id = ${userId}`;
  return { items: r!.items, bytes: Number(r!.bytes) };
}

export interface ItemWrite {
  userId: string;
  kind: ItemKind;
  itemId: string;
  revision: number;
  ciphertext: string | null;
  iv: string | null;
  contentHash: string | null;
  sizeBytes: number;
  deleted: boolean;
  deviceId: string | null;
}

/** Returns the saved item without its payload (the caller sent it). */
export async function insertItem(db: Db, w: ItemWrite): Promise<SyncItem> {
  const rows = await db<MetaRow[]>`
    INSERT INTO items (user_id, kind, item_id, revision, ciphertext, iv, content_hash, size_bytes, deleted, seq, device_id)
    VALUES (${w.userId}, ${w.kind}, ${w.itemId}, ${w.revision}, ${w.ciphertext}, ${w.iv}, ${w.contentHash}, ${w.sizeBytes}, ${w.deleted}, nextval('item_seq'), ${w.deviceId})
    RETURNING ${db(META)}`;
  return mapMeta(rows[0]!);
}

/** Compare-and-set update: only applies when the stored revision equals `expectedRevision`. */
export async function updateItem(db: Db, w: ItemWrite, expectedRevision: number): Promise<SyncItem | null> {
  const rows = await db<MetaRow[]>`
    UPDATE items SET
      revision = ${w.revision}, ciphertext = ${w.ciphertext}, iv = ${w.iv}, content_hash = ${w.contentHash},
      size_bytes = ${w.sizeBytes}, deleted = ${w.deleted}, seq = nextval('item_seq'), device_id = ${w.deviceId}, updated_at = now()
    WHERE user_id = ${w.userId} AND kind = ${w.kind} AND item_id = ${w.itemId} AND revision = ${expectedRevision}
    RETURNING ${db(META)}`;
  return rows[0] ? mapMeta(rows[0]) : null;
}

/**
 * Changes after `since` in sequence order (tombstones included). Returns at most `limit` items and
 * stops early once `byteBudget` of ciphertext has been gathered (always at least one item), so a
 * page stays bounded in memory. `hasMore` tells the client to ask again with the returned cursor.
 */
export async function changesSince(db: Db, userId: string, since: string, limit: number, byteBudget: number): Promise<{ items: SyncItem[]; hasMore: boolean }> {
  const rows = await db<(ItemRow & { page_total: number })[]>`
    WITH p AS (
      SELECT seq, size_bytes FROM items
      WHERE user_id = ${userId} AND seq > ${since}::bigint
      ORDER BY seq ASC LIMIT ${limit + 1}
    ), w AS (
      SELECT seq, sum(size_bytes) OVER (ORDER BY seq) - size_bytes AS before, count(*) OVER () AS total FROM p
    )
    SELECT i.*, w.total::int AS page_total
    FROM w JOIN items i ON i.user_id = ${userId} AND i.seq = w.seq
    WHERE w.before < ${byteBudget}
    ORDER BY i.seq ASC`;
  const taken = rows.slice(0, limit);
  const total = rows[0]?.page_total ?? 0;
  return { items: taken.map(mapItem), hasMore: total > taken.length };
}

/**
 * The user's items in key order, tombstones included, starting after `after`: at most `limit`, and no more once
 * `byteBudget` has been gathered (always at least one). An empty page is the end. By key and not by `seq`, which moves
 * when an item is saved: a slow export would then meet the same item twice.
 */
export async function itemsPage(db: Db, userId: string, after: { kind: ItemKind; id: string } | null, limit: number, byteBudget: number): Promise<SyncItem[]> {
  const rows = await db<ItemRow[]>`
    WITH p AS (
      SELECT kind, item_id, size_bytes FROM items
      WHERE user_id = ${userId} AND (kind, item_id) > (${after?.kind ?? ""}, ${after?.id ?? ""})
      ORDER BY kind, item_id LIMIT ${limit}
    ), w AS (
      SELECT kind, item_id, sum(size_bytes) OVER (ORDER BY kind, item_id) - size_bytes AS before FROM p
    )
    SELECT i.*
    FROM w JOIN items i ON i.user_id = ${userId} AND i.kind = w.kind AND i.item_id = w.item_id
    WHERE w.before < ${byteBudget}
    ORDER BY i.kind, i.item_id`;
  return rows.map(mapItem);
}
