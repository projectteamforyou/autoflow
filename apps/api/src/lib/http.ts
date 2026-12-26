/** Request helpers: typed JSON/query validation, client IP resolution and rate-limit enforcement. */
import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { z, type ZodTypeAny } from "zod";
import { ApiError, errors } from "../errors.js";
import type { AppEnv, AuthContext } from "../deps.js";
import type { AuditActor } from "../db/billing.js";
import type { RateLimiter } from "./rate-limit.js";
import { isModerator, isOperator } from "../services/auth.js";

export function zodDetails(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

/** NUL or an unpaired surrogate (with the `u` flag a well-formed pair is one code point, not two `Cs`). */
const UNSTORABLE_TEXT = /[\0\p{Cs}]/u;
const UNSTORABLE_MESSAGE = "Text must not contain NUL characters or unpaired surrogates";

/**
 * PostgreSQL cannot store U+0000 or unpaired surrogates in text/jsonb and fails the statement,
 * which would surface as a 500. Reject them up front: one pass over every string (object keys
 * included, any depth) of a parsed body or query. Iterative, so deep nesting cannot overflow the stack.
 */
export function assertStorableText(input: unknown): void {
  const values: unknown[] = [input];
  const paths: string[] = [""];
  while (values.length) {
    const v = values.pop();
    const path = paths.pop()!;
    if (typeof v === "string") {
      if (UNSTORABLE_TEXT.test(v)) throw errors.validation([{ path, message: UNSTORABLE_MESSAGE }]);
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const item = v[i];
        if (typeof item === "string" ? UNSTORABLE_TEXT.test(item) : item !== null && typeof item === "object") {
          values.push(item);
          paths.push(path ? `${path}.${i}` : String(i));
        }
      }
    } else if (v !== null && typeof v === "object") {
      for (const k of Object.keys(v)) {
        // The offending key itself is not echoed back; the path names the object that holds it.
        if (UNSTORABLE_TEXT.test(k)) throw errors.validation([{ path, message: UNSTORABLE_MESSAGE }]);
        const item = (v as Record<string, unknown>)[k];
        if (typeof item === "string" ? UNSTORABLE_TEXT.test(item) : item !== null && typeof item === "object") {
          values.push(item);
          paths.push(path ? `${path}.${k}` : k);
        }
      }
    }
  }
}

export async function parseJson<S extends ZodTypeAny>(c: Context<AppEnv>, schema: S): Promise<z.output<S>> {
  const ct = c.req.header("content-type") ?? "";
  if (!/^application\/(.+\+)?json\b/i.test(ct)) throw new ApiError(415, "unsupported_media_type","Content-Type must be application/json");
  // Nothing here inflates request bodies; say so instead of calling a gzip stream "not valid JSON".
  const encoding = c.req.header("content-encoding");
  if (encoding && encoding.trim().toLowerCase() !== "identity") throw new ApiError(415, "unsupported_media_type", "Compressed request bodies are not supported");
  let data: unknown;
  try {
    data = await c.req.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, "invalid_json", "Request body is not valid JSON");
  }
  assertStorableText(data);
  const r = schema.safeParse(data);
  if (!r.success) throw errors.validation(zodDetails(r.error));
  return r.data;
}

export function parseQuery<S extends ZodTypeAny>(c: Context<AppEnv>, schema: S): z.output<S> {
  const query = c.req.query();
  assertStorableText(query);
  const r = schema.safeParse(query);
  if (!r.success) throw errors.validation(zodDetails(r.error));
  return r.data;
}

export function parseParams<S extends ZodTypeAny>(c: Context<AppEnv>, schema: S): z.output<S> {
  const r = schema.safeParse(c.req.param());
  if (!r.success) throw errors.notFound();
  return r.data;
}

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

/**
 * Client IP. Behind Railway (`trustRealIp`) it is `X-Real-IP`, the header Railway documents for this and its edge
 * overwrites on every request. X-Forwarded-For cannot be used there: it ends in an internal Railway hop, so its
 * right-most address is shared by unrelated visitors and one rate-limit bucket would serve all of them.
 *
 * Elsewhere, with `trustProxyHops` = n, the n-th address from the right of X-Forwarded-For is the
 * one our own proxy saw (addresses further left are client-supplied and spoofable).
 */
export function resolveClientIp(c: Context<AppEnv>, trustProxyHops: number, trustRealIp = false): string {
  if (trustRealIp) {
    const real = c.req.header("x-real-ip")?.trim();
    if (real && isIP(real)) return real;
  }
  if (trustProxyHops > 0) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      const candidate = parts[Math.max(0, parts.length - trustProxyHops)];
      if (candidate && IP_RE.test(candidate)) return candidate;
    }
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Rate-limit identity of an address. An IPv6 subscriber is handed at least a /64 and can use any address in it, so
 * the bucket belongs to the /64; an IPv4 address written as `::ffff:a.b.c.d` is that IPv4 address.
 */
export function rateLimitIp(ip: string): string {
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1]!;
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail] = ip.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [];
  // Only the first four groups matter; what "::" stands for is filled with zeros.
  if (tail !== undefined) {
    const right = tail ? tail.split(":") : [];
    // A dotted IPv4 tail takes the place of two groups.
    const width = right.length + (tail.includes(".") ? 1 : 0);
    while (left.length + width < 8) left.push("0");
    left.push(...right);
  }
  return `${left.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Visitors are told apart by a hash under a key that exists only in this process: no address is kept, not even in memory. */
const visitorKey = randomBytes(32);
export const anonKey = (...parts: string[]): string => createHash("sha256").update(visitorKey).update(parts.join("\0")).digest("base64url");

/** Before a mail that a visitor can cause: the server sends only so many in an hour, whoever asks. */
export async function enforceMailTotal(c: Context<AppEnv>): Promise<void> {
  const { limiters, logger } = c.get("deps");
  const r = await limiters.mailTotal.consume("all");
  if (r.allowed) return;
  logger.error("mail.hourly_limit", { path: c.req.path });
  throw errors.rateLimited(r.retryAfterMs);
}

export async function enforce(limiter: RateLimiter, key: string, cost = 1): Promise<void> {
  const r = await limiter.consume(key, cost);
  if (!r.allowed) throw errors.rateLimited(r.retryAfterMs);
}

export function requireAuth(c: Context<AppEnv>): AuthContext {
  const auth = c.get("auth");
  if (!auth) throw errors.unauthorized(c.req.header("authorization") ? "Session is invalid or has expired" : "Authentication required");
  return auth;
}

/** Atlas moderators (role=admin) and deployment operators. */
export function requireAdmin(c: Context<AppEnv>): AuthContext {
  const auth = requireAuth(c);
  if (!isModerator(auth.user, c.get("deps").config.adminEmails)) throw errors.forbidden("Administrator role required");
  return auth;
}

/** Deployment operators only (ADMIN_EMAILS, verified): payment keys, orders, entitlements. */
export function requireOperator(c: Context<AppEnv>): AuthContext {
  const auth = requireAuth(c);
  if (!isOperator(auth.user, c.get("deps").config.adminEmails)) throw errors.forbidden("Operator access required");
  return auth;
}

/** Who did it, for the admin audit log. */
export const auditActor = (c: Context<AppEnv>, a: AuthContext): AuditActor => ({ actorId: a.user.id, actorEmail: a.user.email, ip: c.get("clientIp") });

export const uuidParam = z.string().uuid();
export const base62Param = z.string().regex(/^[0-9A-Za-z]{10}$/);
