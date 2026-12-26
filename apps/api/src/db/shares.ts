/** Short share links for sanitized flows. */
import type { Flow } from "@autoflow/core";
import type { Db } from "./client.js";
import type { RiskLevel } from "./atlas.js";

export interface Share {
  id: string;
  ownerId: string | null;
  flow: Flow;
  contentHash: string;
  riskLevel: RiskLevel;
  riskScore: number;
  permissions: string[];
  sizeBytes: number;
  views: number;
  createdAt: Date;
  expiresAt: Date | null;
}

interface ShareRow {
  id: string;
  owner_id: string | null;
  flow: Flow;
  content_hash: string;
  risk_level: RiskLevel;
  risk_score: number;
  permissions: string[];
  size_bytes: number;
  views: string;
  created_at: Date;
  expires_at: Date | null;
}

const mapShare = (r: ShareRow): Share => ({
  id: r.id,
  ownerId: r.owner_id,
  flow: r.flow,
  contentHash: r.content_hash,
  riskLevel: r.risk_level,
  riskScore: r.risk_score,
  permissions: r.permissions,
  sizeBytes: r.size_bytes,
  views: Number(r.views),
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

/** Returns null on id collision (caller retries with a fresh id). */
export async function insertShare(db: Db, s: Omit<Share, "views" | "createdAt">): Promise<Share | null> {
  const rows = await db<ShareRow[]>`
    INSERT INTO shares (id, owner_id, flow, content_hash, risk_level, risk_score, permissions, size_bytes, expires_at)
    VALUES (${s.id}, ${s.ownerId}, ${db.json(s.flow as never)}, ${s.contentHash}, ${s.riskLevel}, ${s.riskScore}, ${s.permissions}, ${s.sizeBytes}, ${s.expiresAt})
    ON CONFLICT (id) DO NOTHING
    RETURNING *`;
  return rows[0] ? mapShare(rows[0]) : null;
}

/** Fetch a live (unexpired) share and count the view (`count: false` for link checkers that only ask for the headers). */
export async function viewShare(db: Db, id: string, now: Date, count = true): Promise<Share | null> {
  const rows = await db<ShareRow[]>`
    UPDATE shares SET views = views + ${count ? 1 : 0}
    WHERE id = ${id} AND (expires_at IS NULL OR expires_at > ${now})
    RETURNING *`;
  return rows[0] ? mapShare(rows[0]) : null;
}

export async function deleteShare(db: Db, id: string, ownerId: string): Promise<boolean> {
  const rows = await db`DELETE FROM shares WHERE id = ${id} AND owner_id = ${ownerId} RETURNING id`;
  return rows.length === 1;
}

/** Whoever owns it; says what it was. */
export async function deleteAnyShare(db: Db, id: string): Promise<{ name: string; views: number } | null> {
  const rows = await db<{ name: string | null; views: string }[]>`DELETE FROM shares WHERE id = ${id} RETURNING flow->>'name' AS name, views`;
  return rows[0] ? { name: rows[0].name ?? "", views: Number(rows[0].views) } : null;
}

/** Newest first. The ids alone: 500 links can hold 128 MB of flows. */
export async function listOwnerShareIds(db: Db, ownerId: string): Promise<string[]> {
  const rows = await db<{ id: string }[]>`SELECT id FROM shares WHERE owner_id = ${ownerId} ORDER BY created_at DESC, id`;
  return rows.map((r) => r.id);
}

export async function getOwnerShares(db: Db, ownerId: string, ids: string[]): Promise<Share[]> {
  const rows = await db<ShareRow[]>`SELECT * FROM shares WHERE owner_id = ${ownerId} AND id IN ${db(ids)} ORDER BY created_at DESC, id`;
  return rows.map(mapShare);
}

export interface ShareSummary {
  id: string;
  name: string;
  views: number;
  createdAt: Date;
  expiresAt: Date | null;
}

/** The owner's links as a list: the name only, not every flow behind it. */
export async function listOwnerShareSummaries(db: Db, ownerId: string): Promise<ShareSummary[]> {
  const rows = await db<{ id: string; name: string | null; views: string; created_at: Date; expires_at: Date | null }[]>`
    SELECT id, flow->>'name' AS name, views, created_at, expires_at FROM shares WHERE owner_id = ${ownerId} ORDER BY created_at DESC`;
  return rows.map((r) => ({ id: r.id, name: r.name ?? "", views: Number(r.views), createdAt: r.created_at, expiresAt: r.expires_at }));
}

export async function countOwnerShares(db: Db, ownerId: string): Promise<number> {
  const [r] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM shares WHERE owner_id = ${ownerId}`;
  return r!.n;
}

export async function purgeExpiredShares(db: Db, now: Date): Promise<number> {
  const rows = await db`DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at < ${now} RETURNING id`;
  return rows.length;
}
