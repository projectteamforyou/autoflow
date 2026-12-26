/** /v1/auth — signup, login, logout, sessions, email verification and password reset. */
import { Hono } from "hono";
import { z } from "zod";
import { LOCALE_CODES, matchLocale, type LocaleCode } from "@autoflow/core";
import type { AppEnv } from "../deps.js";
import { ApiError } from "../errors.js";
import { anonKey, enforce, enforceMailTotal, parseJson, requireAuth } from "../lib/http.js";
import * as auth from "../services/auth.js";
import { listSessions } from "../db/users.js";

export const LocaleSchema = z.enum(LOCALE_CODES as [LocaleCode, ...LocaleCode[]]);
const Email = z.string().trim().max(254).email();
// Upper bound only here; the real policy (length, not-your-email…) lives in services/auth.
const Password = z.string().min(1).max(1024);
const Token = z.string().min(10).max(200);

export const DisplayName = z.string().trim().min(1).max(60).refine((s) => !auth.isReservedName(s), "This name is reserved");

const SignupBody = z.object({
  email: Email,
  password: Password,
  displayName: DisplayName.nullish(),
  locale: LocaleSchema.optional(),
});
const LoginBody = z.object({ email: z.string().trim().max(254), password: Password });
const TokenBody = z.object({ token: Token });
const ForgotBody = z.object({ email: Email });
const ResetBody = z.object({ token: Token, password: Password });
const ChangeBody = z.object({ currentPassword: Password, newPassword: Password });

function sessionDto(s: auth.IssuedSession) {
  return { token: s.token, expiresAt: s.expiresAt.toISOString() };
}

export function authRoutes() {
  const r = new Hono<AppEnv>();

  r.post("/signup", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.authIp, `ip:${c.get("ipKey")}`);
    const body = await parseJson(c, SignupBody);
    // The apps do not send a locale; the client's Accept-Language decides which language our mails come in.
    const locale = body.locale ?? matchLocale((c.req.header("accept-language") ?? "").split(","));
    // Only accounts that were made count: a mistyped password must not use up the few an address may make in an hour.
    const signupKey = `ip:${c.get("ipKey")}`;
    await enforce(deps.limiters.signup, signupKey);
    let made: Awaited<ReturnType<typeof auth.signup>>;
    try {
      await enforceMailTotal(c);
      made = await auth.signup(deps, { ...body, locale }, c.req.header("user-agent") ?? null);
    } catch (err) {
      await deps.limiters.signup.refund(signupKey);
      throw err;
    }
    const { user, session } = made;
    return c.json({ user: auth.toPublicUser(user, deps.config.adminEmails), session: sessionDto(session) }, 201);
  });

  r.post("/login", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.authIp, `ip:${c.get("ipKey")}`);
    const body = await parseJson(c, LoginBody);
    // One limit per account and address, and a wider one per account against guessing from many addresses. A single
    // limit per account let anyone who knew the email keep its owner out with six wrong passwords; now an address that
    // has signed in to the account before is not held to the wider one. Tokens are taken before the password check (so
    // parallel guesses cannot all slip past a not-yet-spent budget) and given back unless the password was wrong: the
    // owner's own successful logins do not count against them.
    const account = auth.normalizeEmail(body.email);
    const here = anonKey("login", account, c.get("ipKey"));
    const { loginIp, loginAccount, loginKnown } = deps.limiters;
    const known = !(await loginKnown.peek(here)).allowed;
    await enforce(loginIp, here);
    const giveBack = async () => {
      await loginIp.refund(here);
      if (!known) await loginAccount.refund(account);
    };
    try {
      if (!known) await enforce(loginAccount, account);
    } catch (err) {
      await loginIp.refund(here); // nothing was checked
      throw err;
    }
    let result: Awaited<ReturnType<typeof auth.login>>;
    try {
      result = await auth.login(deps, body, c.req.header("user-agent") ?? null);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "invalid_credentials")) await giveBack();
      throw err;
    }
    await giveBack();
    await loginKnown.consume(here);
    return c.json({ user: auth.toPublicUser(result.user, deps.config.adminEmails), session: sessionDto(result.session) });
  });

  r.post("/logout", async (c) => {
    await auth.logout(c.get("deps"), requireAuth(c));
    return c.body(null, 204);
  });

  r.post("/logout-all", async (c) => {
    const revoked = await auth.logoutAll(c.get("deps"), requireAuth(c));
    return c.json({ revoked });
  });

  r.get("/sessions", async (c) => {
    const a = requireAuth(c);
    const deps = c.get("deps");
    const sessions = await listSessions(deps.sql, a.user.id, deps.now());
    return c.json({
      sessions: sessions.map((s) => ({
        id: s.id,
        deviceId: s.deviceId,
        userAgent: s.userAgent,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastUsedAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        current: s.id === a.session.id,
      })),
    });
  });

  r.post("/verify-email", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.authIp, `ip:${c.get("ipKey")}`);
    const { token } = await parseJson(c, TokenBody);
    await auth.verifyEmail(deps, token);
    return c.json({ verified: true });
  });

  r.post("/verify-email/resend", async (c) => {
    const a = requireAuth(c);
    const deps = c.get("deps");
    await enforce(deps.limiters.mailAddress, `verify:${a.user.id}`);
    if (!a.user.emailVerifiedAt) await enforceMailTotal(c);
    await auth.resendVerification(deps, a);
    return c.json({ sent: a.user.emailVerifiedAt === null }, 202);
  });

  r.post("/password/forgot", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.authIp, `ip:${c.get("ipKey")}`);
    const { email } = await parseJson(c, ForgotBody);
    await enforce(deps.limiters.mailIp, `ip:${c.get("ipKey")}`);
    await enforce(deps.limiters.mailAddress, `reset:${auth.normalizeEmail(email)}`);
    await enforceMailTotal(c);
    await auth.requestPasswordReset(deps, email);
    return c.json({ ok: true }, 202);
  });

  r.post("/password/reset", async (c) => {
    const deps = c.get("deps");
    await enforce(deps.limiters.authIp, `ip:${c.get("ipKey")}`);
    const { token, password } = await parseJson(c, ResetBody);
    await auth.resetPassword(deps, token, password);
    return c.json({ ok: true });
  });

  r.post("/password/change", async (c) => {
    const a = requireAuth(c);
    const deps = c.get("deps");
    await enforce(deps.limiters.authAccount, `change:${a.user.id}`);
    const { currentPassword, newPassword } = await parseJson(c, ChangeBody);
    await auth.changePassword(deps, a, currentPassword, newPassword);
    return c.json({ ok: true });
  });

  return r;
}
