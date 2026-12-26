import { DEFAULT_LIMITS } from "../src/config.js";
import { describe, expect, it } from "vitest";
import { makeApp, useTestDb } from "./helpers.js";
import { sha256 } from "../src/lib/crypto.js";
import { purgeDeadSessions } from "../src/db/users.js";

const db = useTestDb();

describe("signup / login / logout", () => {
  it("signs up, returns an opaque bearer token and stores only its hash", async () => {
    const t = makeApp(db);
    const r = await t.call("POST", "/v1/auth/signup", { body: { email: "Alice@Example.com", password: "a long passphrase!", locale: "ko", displayName: "Alice" } });
    expect(r.status).toBe(201);
    expect(r.json.user).toMatchObject({ email: "Alice@Example.com", emailVerified: false, locale: "ko", displayName: "Alice", role: "user" });
    const token: string = r.json.session.token;
    expect(token).toMatch(/^afs_[A-Za-z0-9_-]{43}$/);
    expect(new Date(r.json.session.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const rows = await db.sql`SELECT token_hash FROM sessions WHERE user_id = ${r.json.user.id}`;
    expect(rows).toHaveLength(1);
    expect(Buffer.compare(rows[0]!.token_hash, sha256(token))).toBe(0);
    expect(JSON.stringify(rows)).not.toContain(token);

    const [u] = await db.sql`SELECT password_hash FROM users WHERE id = ${r.json.user.id}`;
    expect(u!.password_hash).toMatch(/^scrypt\$15\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);

    const me = await t.call("GET", "/v1/me", { token });
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe("Alice@Example.com");
  });

  it("rejects duplicate emails case-insensitively", async () => {
    const t = makeApp(db);
    await t.signup({ email: "dup@example.com" });
    const r = await t.call("POST", "/v1/auth/signup", { body: { email: "DUP@example.com ", password: "another passphrase" } });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("email_taken");
  });

  it("enforces the password policy and validates input", async () => {
    const t = makeApp(db);
    const short = await t.call("POST", "/v1/auth/signup", { body: { email: "p1@example.com", password: "short" } });
    expect(short.status).toBe(400);
    expect(short.json.error.code).toBe("validation_failed");
    const same = await t.call("POST", "/v1/auth/signup", { body: { email: "samesame1@example.com", password: "samesame1@example.com" } });
    expect(same.status).toBe(400);
    const bad = await t.call("POST", "/v1/auth/signup", { body: { email: "not-an-email", password: "long enough password" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.details[0].path).toBe("email");
    const invalidJson = await t.call("POST", "/v1/auth/signup", { raw: "{nope", headers: { "Content-Type": "application/json" } });
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.json.error.code).toBe("invalid_json");
    const wrongType = await t.call("POST", "/v1/auth/signup", { raw: "email=a", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(wrongType.status).toBe(415);
  });

  it("logs in with the right password only, with identical errors for unknown accounts", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const ok = await t.call("POST", "/v1/auth/login", { body: { email: u.email.toUpperCase(), password: u.password } });
    expect(ok.status).toBe(200);
    expect(ok.json.session.token).not.toBe(u.token);
    const wrong = await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: "wrong password!!" } });
    expect(wrong.status).toBe(401);
    const unknown = await t.call("POST", "/v1/auth/login", { body: { email: "nobody-here@example.com", password: "wrong password!!" } });
    expect(unknown.status).toBe(401);
    expect(unknown.json).toEqual(wrong.json);
  });

  it("logout revokes the current session only; logout-all revokes every session", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const second = (await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).json.session.token;
    const third = (await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).json.session.token;

    const sessions = await t.call("GET", "/v1/auth/sessions", { token: u.token });
    expect(sessions.json.sessions).toHaveLength(3);
    expect(sessions.json.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);

    expect((await t.call("POST", "/v1/auth/logout", { token: u.token })).status).toBe(204);
    const after = await t.call("GET", "/v1/me", { token: u.token });
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain("Bearer");
    expect((await t.call("GET", "/v1/me", { token: second })).status).toBe(200);

    const all = await t.call("POST", "/v1/auth/logout-all", { token: second });
    expect(all.json.revoked).toBe(2);
    expect((await t.call("GET", "/v1/me", { token: second })).status).toBe(401);
    expect((await t.call("GET", "/v1/me", { token: third })).status).toBe(401);
  });

  it("rejects missing, malformed and unknown tokens", async () => {
    const t = makeApp(db);
    expect((await t.call("GET", "/v1/me")).status).toBe(401);
    expect((await t.call("GET", "/v1/me", { headers: { Authorization: "Basic abc" } })).status).toBe(401);
    expect((await t.call("GET", "/v1/me", { token: `afs_${"A".repeat(43)}` })).status).toBe(401);
  });
});

describe("session expiry", () => {
  it("expires sessions after 30 days of inactivity and slides the window on use", async () => {
    let now = new Date("2030-01-01T00:00:00Z");
    const t = makeApp(db, { now: () => now });
    const u = await t.signup();
    const [s0] = await db.sql<{ expires_at: Date }[]>`SELECT expires_at FROM sessions WHERE user_id = ${u.user.id}`;
    expect(s0!.expires_at.toISOString()).toBe("2030-01-31T00:00:00.000Z");

    // 20 days later the session is used → expiry slides to day 50.
    now = new Date("2030-01-21T00:00:00Z");
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(200);
    const [s1] = await db.sql<{ expires_at: Date }[]>`SELECT expires_at FROM sessions WHERE user_id = ${u.user.id}`;
    expect(s1!.expires_at.toISOString()).toBe("2030-02-20T00:00:00.000Z");

    // Day 49: still valid. Day 81 (31 days idle): expired.
    now = new Date("2030-02-19T00:00:00Z");
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(200);
    now = new Date("2030-03-22T00:00:00Z");
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(401);
  });
});

describe("email verification and password reset", () => {
  it("verifies email with a single-use hashed token", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const token = t.tokenFromMail(u.email, "verify_email");
    expect(token).toMatch(/^afv_/);
    const stored = await db.sql`SELECT token_hash FROM email_tokens WHERE user_id = ${u.user.id}`;
    expect(Buffer.compare(stored[0]!.token_hash, sha256(token))).toBe(0);

    expect((await t.call("POST", "/v1/auth/verify-email", { body: { token } })).status).toBe(200);
    expect((await t.call("GET", "/v1/me", { token: u.token })).json.user.emailVerified).toBe(true);
    // Opening the same link again (another device, a reload) is not an error once the address is verified.
    expect((await t.call("POST", "/v1/auth/verify-email", { body: { token } })).status).toBe(200);
    const bogus = await t.call("POST", "/v1/auth/verify-email", { body: { token: "afv_" + "x".repeat(43) } });
    expect(bogus.status).toBe(400);
    expect(bogus.json.error.code).toBe("invalid_token");
  });

  it("resend issues a new verification link; either link verifies, then the rest are spent", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const first = t.tokenFromMail(u.email, "verify_email");
    expect((await t.call("POST", "/v1/auth/verify-email/resend", { token: u.token })).status).toBe(202);
    const second = t.tokenFromMail(u.email, "verify_email");
    expect(second).not.toBe(first);
    // The slow first mail still works.
    expect((await t.call("POST", "/v1/auth/verify-email", { body: { token: first } })).status).toBe(200);
    expect((await t.call("GET", "/v1/me", { token: u.token })).json.user.emailVerified).toBe(true);
    // The second one is spent by then, but still answers "verified" rather than an error.
    expect((await t.call("POST", "/v1/auth/verify-email", { body: { token: second } })).status).toBe(200);
  });

  it("keeps an earlier reset link valid until one link is used", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    await t.call("POST", "/v1/auth/password/forgot", { body: { email: u.email } });
    const first = t.tokenFromMail(u.email, "password_reset");
    await t.call("POST", "/v1/auth/password/forgot", { body: { email: u.email } });
    const second = t.tokenFromMail(u.email, "password_reset");
    expect(second).not.toBe(first);
    expect((await t.call("POST", "/v1/auth/password/reset", { body: { token: first, password: "brand new passphrase" } })).status).toBe(200);
    // Once a reset went through, the other link must not be able to undo it.
    expect((await t.call("POST", "/v1/auth/password/reset", { body: { token: second, password: "another passphrase" } })).status).toBe(400);
  });

  it("resets the password, revoking all sessions; does not reveal unknown emails", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const unknown = await t.call("POST", "/v1/auth/password/forgot", { body: { email: "ghost@example.com" } });
    expect(unknown.status).toBe(202);
    const known = await t.call("POST", "/v1/auth/password/forgot", { body: { email: u.email } });
    expect(known.status).toBe(202);
    expect(known.json).toEqual(unknown.json);

    const token = t.tokenFromMail(u.email, "password_reset");
    expect(token).toMatch(/^afr_/);
    const weak = await t.call("POST", "/v1/auth/password/reset", { body: { token, password: "short" } });
    expect(weak.status).toBe(400);
    // A failed policy check must not burn the token.
    const r = await t.call("POST", "/v1/auth/password/reset", { body: { token, password: "brand new passphrase" } });
    expect(r.status).toBe(200);
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: "brand new passphrase" } })).status).toBe(200);
    expect((await t.call("POST", "/v1/auth/password/reset", { body: { token, password: "another passphrase" } })).status).toBe(400);
    expect(t.mailer.last(u.email, "password_changed")).toBeDefined();
  });

  it("rejects expired reset tokens", async () => {
    let now = new Date();
    const t = makeApp(db, { now: () => now });
    const u = await t.signup();
    await t.call("POST", "/v1/auth/password/forgot", { body: { email: u.email } });
    const token = t.tokenFromMail(u.email, "password_reset");
    now = new Date(now.getTime() + 61 * 60_000);
    expect((await t.call("POST", "/v1/auth/password/reset", { body: { token, password: "brand new passphrase" } })).status).toBe(400);
  });

  it("changes the password with the current one and signs out other sessions", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const other = (await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).json.session.token;
    const bad = await t.call("POST", "/v1/auth/password/change", { token: u.token, body: { currentPassword: "nope nope nope", newPassword: "fresh passphrase 1" } });
    expect(bad.status).toBe(401);
    const ok = await t.call("POST", "/v1/auth/password/change", { token: u.token, body: { currentPassword: u.password, newPassword: "fresh passphrase 1" } });
    expect(ok.status).toBe(200);
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(200);
    expect((await t.call("GET", "/v1/me", { token: other })).status).toBe(401);
  });

  it("updates the profile", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const r = await t.call("PATCH", "/v1/me", { token: u.token, body: { displayName: "Neo", locale: "ja" } });
    expect(r.status).toBe(200);
    expect(r.json.user).toMatchObject({ displayName: "Neo", locale: "ja" });
    expect((await t.call("PATCH", "/v1/me", { token: u.token, body: { locale: "xx" } })).status).toBe(400);
    expect((await t.call("PATCH", "/v1/me", { token: u.token, body: {} })).status).toBe(400);
  });
});

describe("session housekeeping", () => {
  it("purges sessions expired or revoked more than a week ago, in two index-friendly deletes", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const tokens = [u.token];
    for (let i = 0; i < 3; i++) tokens.push((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).json.session.token);
    const hashes = tokens.map((tok) => sha256(tok));
    const now = new Date("2026-10-01T00:00:00Z");
    const eightDays = new Date(now.getTime() - 8 * 86_400_000);
    const sixDays = new Date(now.getTime() - 6 * 86_400_000);
    await db.sql`UPDATE sessions SET expires_at = ${eightDays} WHERE token_hash = ${hashes[1]!}`;
    await db.sql`UPDATE sessions SET revoked_at = ${eightDays} WHERE token_hash = ${hashes[2]!}`;
    await db.sql`UPDATE sessions SET revoked_at = ${sixDays} WHERE token_hash = ${hashes[3]!}`;
    expect(await purgeDeadSessions(db.sql, now)).toBe(2);
    expect(await purgeDeadSessions(db.sql, now)).toBe(0);
    const left = await db.sql<{ token_hash: Buffer }[]>`SELECT token_hash FROM sessions WHERE user_id = ${u.user.id}`;
    expect(left.map((r) => Buffer.from(r.token_hash).toString("hex")).sort()).toEqual([hashes[0]!, hashes[3]!].map((h) => h.toString("hex")).sort());
  });
});

describe("rate limits", () => {
  it("limits auth attempts per IP", async () => {
    const t = makeApp(db, { limits: { rate: { authIp: { capacity: 3, refillPerMinute: 1 } } } });
    const body = { email: "rl-ip@example.com", password: "whatever password" };
    for (let i = 0; i < 3; i++) expect((await t.call("POST", "/v1/auth/login", { body, ip: "203.0.113.9" })).status).toBe(401);
    const limited = await t.call("POST", "/v1/auth/login", { body, ip: "203.0.113.9" });
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // A different client is unaffected.
    expect((await t.call("POST", "/v1/auth/login", { body, ip: "203.0.113.10" })).status).toBe(401);
  });

  it("wrong passwords from other addresses do not keep the owner out", async () => {
    const t = makeApp(db, { limits: { rate: { loginIp: { capacity: 6, refillPerMinute: 1 }, loginAccount: { capacity: 8, refillPerMinute: 0.001 }, loginKnown: { capacity: 1, refillPerMinute: 0.001 } } } });
    const u = await t.signup();
    const login = (password: string, ip: string) => t.call("POST", "/v1/auth/login", { body: { email: u.email, password }, ip }).then((r) => r.status);
    expect(await login(u.password, "192.0.2.50")).toBe(200);
    // One address uses up its own share, then others use up the account's.
    for (let i = 0; i < 6; i++) expect(await login("bad password!!", "203.0.113.1")).toBe(401);
    expect(await login("bad password!!", "203.0.113.1")).toBe(429);
    expect(await login(u.password, "192.0.2.60")).toBe(200);
    for (let i = 0; i < 2; i++) expect(await login("bad password!!", `203.0.113.${i + 2}`)).toBe(401);
    expect(await login(u.password, "198.51.100.1")).toBe(429);
    // The owner's address has signed in before.
    expect(await login(u.password, "192.0.2.50")).toBe(200);
  });

  it("limits new accounts per address, not counting those that were refused", async () => {
    const t = makeApp(db, { limits: { rate: { signup: { capacity: 2, refillPerMinute: 0.001 } } } });
    const make = (email: string, password = "a long passphrase!") => t.call("POST", "/v1/auth/signup", { body: { email, password } }).then((r) => r.status);
    expect(await make("cap1@example.com")).toBe(201);
    expect(await make("cap1@example.com")).toBe(409);
    expect(await make("cap2@example.com", "short")).toBe(400);
    expect(await make("cap2@example.com")).toBe(201);
    expect(await make("cap3@example.com")).toBe(429);
  });

  it("does not let one visitor use up the mails of everybody", async () => {
    const t = makeApp(db, { limits: { rate: { mailIp: DEFAULT_LIMITS.rate.mailIp, mailTotal: { capacity: 20, refillPerMinute: 0.001 } } } });
    const forgot = (i: number, ip: string) => t.call("POST", "/v1/auth/password/forgot", { ip, body: { email: `flood${i}@example.com` } }).then((r) => r.status);
    const seen: number[] = [];
    for (let i = 0; i < 30; i++) seen.push(await forgot(i, "203.0.113.77"));
    expect(seen.filter((x) => x === 202)).toHaveLength(10);
    expect(await forgot(99, "203.0.113.78")).toBe(202);
  });

  it("sends only so many mails to one address, and in all, and refuses nobody for it", async () => {
    const t = makeApp(db, { limits: { rate: { mailAddress: { capacity: 2, refillPerMinute: 0.001 }, mailTotal: { capacity: 4, refillPerMinute: 0.001 } } } });
    const u = await t.signup();
    const sent = (email: string, tag: string) => t.mailer.sent.filter((m) => m.to === email && m.tag === tag).length;
    const forgot = (email: string) => t.call("POST", "/v1/auth/password/forgot", { body: { email } }).then((r) => r.status);
    expect([await forgot(u.email), await forgot(u.email), await forgot(u.email)]).toEqual([202, 202, 202]);
    expect(sent(u.email, "password_reset")).toBe(2);
    // Failed sign-ups and unknown addresses send nothing and use nothing up.
    for (let i = 0; i < 9; i++) {
      await t.call("POST", "/v1/auth/signup", { body: { email: `nobody${i}@example.com`, password: "short" } });
      await forgot(`nobody${i}@example.com`);
    }
    const last = await t.signup();
    expect(sent(last.email, "verify_email")).toBe(1);
    // The hour is used up: the account is made all the same, its mail can be asked for later.
    const late = await t.signup();
    expect(sent(late.email, "verify_email")).toBe(0);
    expect((await t.call("GET", "/v1/me", { token: late.token })).status).toBe(200);
  });

  it("refuses a name that looks like ours", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const name = (displayName: string) => t.call("PATCH", "/v1/me", { token: u.token, body: { displayName } }).then((r) => r.status);
    for (const n of ["AutoFlow", "ＡｕｔｏＦｌｏｗ", "Auto-Flow Team", "official", "Admin", "운영자"]) expect(await name(n), n).toBe(400);
    for (const n of ["Automatic Flo", "Administrator Kim", "민수"]) expect(await name(n), n).toBe(200);
  });

  it("limits login attempts per account across IPs", async () => {
    const t = makeApp(db, { limits: { rate: { loginAccount: { capacity: 2, refillPerMinute: 1 } } } });
    const u = await t.signup();
    for (let i = 0; i < 2; i++) expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: "bad password!!" }, ip: `192.0.2.${i + 1}` })).status).toBe(401);
    const limited = await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password }, ip: "192.0.2.99" });
    expect(limited.status).toBe(429);
  });

  it("charges the per-account login bucket only for wrong passwords, so correct logins cannot lock an account", async () => {
    const t = makeApp(db, { limits: { rate: { loginIp: { capacity: 2, refillPerMinute: 1 } } } });
    const u = await t.signup();
    // Many successful logins in a row: none of them spends a token.
    for (let i = 0; i < 5; i++) expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(200);
    // One failure, then success still works; the second failure empties the bucket.
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: "nope nope nope" } })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(200);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: "nope nope nope" } })).status).toBe(401);
    const locked = await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } });
    expect(locked.status).toBe(429);
    expect(locked.json.error.code).toBe("rate_limited");
    // Unknown accounts are throttled the same way (no oracle for registered emails).
    const ghost = { email: "ghost-account@example.com", password: "whatever password" };
    for (let i = 0; i < 2; i++) expect((await t.call("POST", "/v1/auth/login", { body: ghost })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: ghost })).status).toBe(429);
  });

  it("applies a global per-IP limit and uses the proxy-appended X-Forwarded-For entry", async () => {
    const t = makeApp(db, { limits: { rate: { global: { capacity: 2, refillPerMinute: 1 } } } });
    expect((await t.call("GET", "/v1/meta", { headers: { "X-Forwarded-For": "1.1.1.1, 10.0.0.1" } })).status).toBe(200);
    // Spoofed left-most entries do not create a fresh bucket: the proxy-appended one is used.
    expect((await t.call("GET", "/v1/meta", { headers: { "X-Forwarded-For": "2.2.2.2, 10.0.0.1" } })).status).toBe(200);
    expect((await t.call("GET", "/v1/meta", { headers: { "X-Forwarded-For": "3.3.3.3, 10.0.0.1" } })).status).toBe(429);
    expect((await t.call("GET", "/health", { headers: { "X-Forwarded-For": "10.0.0.1" } })).status).toBe(200);
  });

  it("a sign-in with the old password during a reset leaves no session", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    await t.call("POST", "/v1/auth/password/forgot", { body: { email: u.email } });
    const token = t.tokenFromMail(u.email, "password_reset");
    const next = "another good password 42";
    const [reset, ...logins] = await Promise.all([
      t.call("POST", "/v1/auth/password/reset", { body: { token, password: next } }),
      ...Array.from({ length: 6 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i * 15));
        return t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } });
      }),
    ]);
    expect(reset.status, reset.text).toBeLessThan(300);
    for (const l of logins) if (l.status === 200) expect((await t.call("GET", "/v1/me", { token: l.json.session.token })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: next } })).status).toBe(200);
  });
});
