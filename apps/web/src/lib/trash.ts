/**
 * Flows the user deleted, kept for a month. "Undo" was only in the notice: once that was closed or the page loaded again,
 * a flow deleted by mistake was gone. On this device only, and never part of sync, backups or sharing.
 */
import type { Flow } from "@autoflow/core";
import { db } from "./db";

export interface Trashed {
  flow: Flow;
  at: number;
}

const KEY = "trash";
const MAX = 500;
const KEPT_FOR = 30 * 86_400_000;

export async function readTrash(now = Date.now()): Promise<Trashed[]> {
  const list = await db.get<Trashed[]>("kv", KEY).catch(() => undefined);
  return (Array.isArray(list) ? list : []).filter((x) => x?.flow?.id && x.at > now - KEPT_FOR);
}

const write = (list: Trashed[]) => db.put("kv", list.slice(0, MAX), KEY);

/** Never in the way of deleting: a full storage is often why somebody deletes. */
export async function toTrash(flows: Flow[], now = Date.now()): Promise<void> {
  if (!flows.length) return;
  const ids = new Set(flows.map((f) => f.id));
  await write([...flows.map((flow) => ({ flow, at: now })), ...(await readTrash(now)).filter((x) => !ids.has(x.flow.id))]).catch(() => undefined);
}

export async function dropFromTrash(ids?: readonly string[]): Promise<Trashed[]> {
  const left = ids ? (await readTrash()).filter((x) => !ids.includes(x.flow.id)) : [];
  await write(left);
  return left;
}
