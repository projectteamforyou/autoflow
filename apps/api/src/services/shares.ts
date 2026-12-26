/** Short share links: validated, sanitized flows behind a 10-character base62 id. */
import { analyzeRisk, lintFlow, type Flow } from "@autoflow/core";
import { ApiError, errors } from "../errors.js";
import type { AppDeps, AuthContext } from "../deps.js";
import * as shares from "../db/shares.js";
import type { Share, ShareSummary } from "../db/shares.js";
import { insertAudit, type AuditActor } from "../db/billing.js";
import { lockUser } from "../db/users.js";
import { base62Id } from "../lib/crypto.js";
import { vetFlow } from "./atlas.js";

export interface ShareDto {
  id: string;
  url: string;
  flow: Flow;
  contentHash: string;
  risk: { level: string; score: number; permissions: string[]; needsConfirm: boolean; findings: ReturnType<typeof analyzeRisk>["findings"] };
  lint: ReturnType<typeof lintFlow>;
  views: number;
  createdAt: string;
  expiresAt: string | null;
  owned: boolean;
}

export function toShareDto(deps: AppDeps, s: Share, viewerId: string | undefined): ShareDto {
  const risk = analyzeRisk(s.flow);
  return {
    id: s.id,
    url: `${deps.config.publicAppUrl}/s/${s.id}`,
    flow: s.flow,
    contentHash: s.contentHash,
    risk: { level: risk.level, score: risk.score, permissions: risk.permissions, needsConfirm: risk.needsConfirm, findings: risk.findings },
    lint: lintFlow(s.flow, { knownFlowIds: [] }),
    views: s.views,
    createdAt: s.createdAt.toISOString(),
    expiresAt: s.expiresAt?.toISOString() ?? null,
    owned: viewerId !== undefined && viewerId === s.ownerId,
  };
}

/** Links of a signed-in owner may live forever, so their number is capped (counted under the user's lock). */
async function insertOwned(deps: AppDeps, auth: AuthContext, row: Parameters<typeof shares.insertShare>[1]): Promise<Share | null> {
  const max = deps.config.limits.shares.maxPerOwner;
  return deps.sql.begin(async (tx) => {
    if (!(await lockUser(tx, auth.user.id))) throw errors.unauthorized("Account no longer exists");
    if ((await shares.countOwnerShares(tx, auth.user.id)) >= max) {
      throw new ApiError(403, "quota_exceeded", `You can keep at most ${max} share links; delete an old one first`);
    }
    return shares.insertShare(tx, row);
  });
}

export async function create(deps: AppDeps, auth: AuthContext | undefined, input: { flow: unknown; expiresInDays?: number }): Promise<Share> {
  const sizeBytes = Buffer.byteLength(JSON.stringify(input.flow ?? null));
  if (sizeBytes > deps.config.limits.shares.maxFlowBytes) throw new ApiError(413, "payload_too_large", `Shared flows are limited to ${deps.config.limits.shares.maxFlowBytes} bytes`);
  const { flow, risk, contentHash } = await vetFlow(input.flow);
  // A signed-in owner may keep a link forever (they can delete it); an anonymous share has no owner to clean
  // it up, so it always expires — after the requested days or the anonymous default.
  const days = input.expiresInDays ?? (auth ? null : deps.config.limits.shares.anonymousExpiryDays);
  const expiresAt = days ? new Date(deps.now().getTime() + days * 86_400_000) : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = {
      id: base62Id(10),
      ownerId: auth?.user.id ?? null,
      flow,
      contentHash,
      riskLevel: risk.level,
      riskScore: risk.score,
      permissions: risk.permissions,
      sizeBytes,
      expiresAt,
    };
    const share = auth ? await insertOwned(deps, auth, row) : await shares.insertShare(deps.sql, row);
    if (share) return share;
  }
  throw new ApiError(503, "service_unavailable", "Could not allocate a share id, try again");
}

export async function view(deps: AppDeps, id: string, count = true): Promise<Share> {
  const s = await shares.viewShare(deps.sql, id, deps.now(), count);
  if (!s) throw errors.notFound("Share");
  return s;
}

export async function remove(deps: AppDeps, auth: AuthContext, id: string): Promise<void> {
  if (!(await shares.deleteShare(deps.sql, id, auth.user.id))) throw errors.notFound("Share");
}

/** The audit entry commits with the deletion. It names the flow: afterwards nothing else says what the link was. */
export async function takeDown(deps: AppDeps, actor: AuditActor, id: string): Promise<void> {
  await deps.sql.begin(async (tx) => {
    const gone = await shares.deleteAnyShare(tx, id);
    if (!gone) throw errors.notFound("Share");
    await insertAudit(tx, { ...actor, action: "share.remove", target: id, details: gone });
  });
  deps.logger.info("share.taken_down", { adminId: actor.actorId });
}

export async function mine(deps: AppDeps, auth: AuthContext): Promise<ShareSummary[]> {
  return shares.listOwnerShareSummaries(deps.sql, auth.user.id);
}
