/** /v1/shares — short links for sanitized, validated flows. */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../deps.js";
import { auditActor, base62Param, enforce, parseJson, parseParams, requireAdmin, requireAuth } from "../lib/http.js";
import * as shares from "../services/shares.js";

const IdParams = z.object({ id: base62Param });

export function shareRoutes() {
  const r = new Hono<AppEnv>();

  r.post("/", async (c) => {
    const deps = c.get("deps");
    const viewer = c.get("auth");
    await enforce(deps.limiters.shareIp, viewer ? `share:u:${viewer.user.id}` : `share:ip:${c.get("ipKey")}`);
    const body = await parseJson(c, z.object({ flow: z.record(z.unknown()), expiresInDays: z.number().int().min(1).max(deps.config.limits.shares.maxExpiryDays).optional() }));
    const share = await shares.create(deps, viewer, body);
    return c.json({ share: shares.toShareDto(deps, share, viewer?.user.id) }, 201);
  });

  r.get("/mine", async (c) => {
    const a = requireAuth(c);
    const deps = c.get("deps");
    const list = await shares.mine(deps, a);
    return c.json({
      shares: list.map((s) => ({ id: s.id, name: s.name, views: s.views, createdAt: s.createdAt.toISOString(), expiresAt: s.expiresAt?.toISOString() ?? null })),
    });
  });

  r.get("/:id", async (c) => {
    const deps = c.get("deps");
    const { id } = parseParams(c, IdParams);
    const share = await shares.view(deps, id, c.req.method !== "HEAD");
    return c.json({ share: shares.toShareDto(deps, share, c.get("auth")?.user.id) });
  });

  r.delete("/:id", async (c) => {
    const a = requireAuth(c);
    const { id } = parseParams(c, IdParams);
    await shares.remove(c.get("deps"), a, id);
    return c.body(null, 204);
  });

  return r;
}

/** /v1/admin/shares: a link somebody passes around cannot be reported like a template, so an operator takes it down by its id. */
export function adminShareRoutes() {
  const r = new Hono<AppEnv>();

  r.delete("/:id", async (c) => {
    const a = requireAdmin(c);
    const { id } = parseParams(c, IdParams);
    await shares.takeDown(c.get("deps"), auditActor(c, a), id);
    return c.body(null, 204);
  });

  return r;
}
