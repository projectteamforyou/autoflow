/** Races, proxy addresses, upload refusals, retention and mail delivery: each case failed before it was fixed. */
import { gzipSync } from "node:zlib";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { LOCALE_CODES } from "@autoflow/core";
import { describe, expect, it, vi } from "vitest";
import { lockUser, purgeExpiredEmailTokens } from "../src/db/users.js";
import { forgetAuditIps } from "../src/db/billing.js";
import * as devices from "../src/db/devices.js";
import { purgeOldReports, setTemplateStatus } from "../src/db/atlas.js";
import { MemoryTokenBucket } from "../src/lib/rate-limit.js";
import { rateLimitIp } from "../src/lib/http.js";
import { createLogger } from "../src/logger.js";
import { ResendMailer, fireAndForget, type MailMessage } from "../src/mail/mailer.js";
import { MAIL_TEXTS, accountDeletedMessage, passwordChangedMessage, passwordResetMessage, purchaseMessage, verifyEmailMessage } from "../src/mail/templates.js";
import { b64, makeApp, sampleFlow, useTestDb } from "./helpers.js";

const db = useTestDb();
const item = () => ({ ciphertext: b64(60), iv: b64(12), contentHash: "a".repeat(64) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parallel requests", () => {
  it("registers one device for one session", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const r = await Promise.all(Array.from({ length: 6 }, () => t.call("POST", "/v1/devices", { token: u.token, body: { name: "PC", platform: "windows" } })));
    expect(new Set(r.map((x) => x.json.device.id)).size).toBe(1);
    expect((await t.call("GET", "/v1/devices", { token: u.token })).json.devices).toHaveLength(1);
  });

  it("keeps the rating aggregate exact when votes overlap", async () => {
    const t = makeApp(db);
    const author = await t.signup({ verified: true });
    const id = (await t.call("POST", "/v1/atlas/templates", { token: author.token, body: { flow: sampleFlow(), category: "office" } })).json.template.id as string;
    const [a, b] = [await t.signup(), await t.signup()];
    // Vote A holds its transaction open until vote B is waiting for it: B's snapshot does not contain A's vote.
    const bVote = await db.sql.begin(async (tx) => {
      await tx`INSERT INTO atlas_ratings (template_id, user_id, stars) VALUES (${id}, ${a.user.id}, 5)`;
      const p = db.sql`INSERT INTO atlas_ratings (template_id, user_id, stars) VALUES (${id}, ${b.user.id}, 3)`.execute();
      await sleep(200);
      return [p];
    });
    await bVote[0];
    const { rating } = (await t.call("GET", `/v1/atlas/templates/${id}`)).json.template;
    expect(rating).toEqual({ average: 4, count: 2 });
  });

  it("auto-hides only what is still published, so a report cannot undo a removal", async () => {
    const t = makeApp(db);
    const author = await t.signup({ verified: true });
    const id = (await t.call("POST", "/v1/atlas/templates", { token: author.token, body: { flow: sampleFlow(), category: "office" } })).json.template.id as string;
    await setTemplateStatus(db.sql, id, "removed");
    await setTemplateStatus(db.sql, id, "hidden", "published");
    expect((await db.sql`SELECT status FROM atlas_templates WHERE id = ${id}`)[0]!.status).toBe("removed");
  });

  it("holds the per-author publish quota", async () => {
    const t = makeApp(db, { limits: { atlas: { maxPerAuthor: 2 } } });
    const author = await t.signup({ verified: true });
    const r = await Promise.all(
      Array.from({ length: 6 }, (_, i) => t.call("POST", "/v1/atlas/templates", { token: author.token, body: { flow: sampleFlow({ name: `F${i}`, description: `d${i}` }), category: "office" } })),
    );
    expect(r.map((x) => x.status).sort()).toEqual([201, 201, 403, 403, 403, 403]);
  });

  it("answers 401, not 500, when the device is revoked while a write waits", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const device = (await t.call("POST", "/v1/devices", { token: u.token, body: { name: "PC", platform: "windows" } })).json.device.id as string;
    const put = await db.sql.begin(async (tx) => {
      await lockUser(tx, u.user.id);
      const p = t.call("PUT", "/v1/sync/items/flow/x", { token: u.token, headers: { "If-Match": "0" }, body: item() });
      await sleep(200);
      await devices.deleteDevice(tx, u.user.id, device);
      return [p];
    });
    expect((await put[0])!.status).toBe(401);
  });

  it("runs one statistics query for a burst on a cold cache", async () => {
    vi.resetModules();
    const snapshot = vi.fn(async () => {
      await sleep(30);
      return { visitsTotal: 1 };
    });
    vi.doMock("../src/db/stats.js", async (orig) => ({ ...(await orig<object>()), snapshot }));
    const { statsRoutes } = await import("../src/routes/stats.js");
    const { Hono } = await import("hono");
    const { deps } = makeApp(db);
    const app = new Hono();
    app.use(async (c, next) => {
      c.set("deps" as never, deps as never);
      await next();
    });
    app.route("/", statsRoutes() as never);
    const r = await Promise.all(Array.from({ length: 20 }, () => app.request("/")));
    expect(r.every((x) => x.status === 200)).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(1);
    vi.doUnmock("../src/db/stats.js");
  });
});

describe("client addresses behind a proxy", () => {
  const limits = { rate: { authIp: { capacity: 3, refillPerMinute: 0.001 } } };
  const login = (t: ReturnType<typeof makeApp>, headers: Record<string, string>, i = 0) =>
    t.call("POST", "/v1/auth/login", { headers, body: { email: `nobody${i}@example.com`, password: "whatever password" } });

  it("tells clients apart by X-Real-IP when they share the last forwarded hop", async () => {
    const t = makeApp(db, { trustRealIp: true, limits });
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await login(t, { "X-Real-IP": `203.0.113.${i}`, "X-Forwarded-For": `203.0.113.${i}, 100.64.0.2` }, i)).status);
    expect(codes).toEqual(Array(6).fill(401));
  });

  it("ignores X-Real-IP unless the deployment says it can be trusted", async () => {
    const t = makeApp(db, { limits });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await login(t, { "X-Real-IP": `203.0.113.${i}` }, i)).status);
    expect(codes).toEqual([401, 401, 401, 429]);
  });

  it("counts a whole IPv6 /64 as one client", async () => {
    const t = makeApp(db, { limits });
    const codes = [];
    for (let i = 1; i < 5; i++) codes.push((await login(t, { "X-Forwarded-For": `2001:db8:1:2::${i}` }, i)).status);
    expect(codes).toEqual([401, 401, 401, 429]);
    expect((await login(t, { "X-Forwarded-For": "2001:db8:1:3::1" }, 9)).status).toBe(401);
    expect(rateLimitIp("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(rateLimitIp("2001:db8::1")).toBe(rateLimitIp("2001:0db8:0:0:ffff::2"));
  });

  it("does not rescan the whole table for every new key under a flood", () => {
    const b = new MemoryTokenBucket({ capacity: 5, refillPerMinute: 1 }, Date.now, 1_000) as unknown as { evict: () => void; consume: (k: string) => unknown };
    const spy = vi.spyOn(b, "evict");
    for (let i = 0; i < 3_000; i++) b.consume(`k${i}`);
    expect(spy.mock.calls.length).toBeLessThan(100);
  });
});

describe("request bodies", () => {
  it("refuses compressed bodies with 415", async () => {
    const t = makeApp(db);
    const res = await t.app.request("/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" }, body: gzipSync('{"email":"a@example.com","password":"x"}') });
    expect(res.status).toBe(415);
  });

  it("answers a malformed sync cursor with 400", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    for (const since of ["x", "-1", "9223372036854775808"]) expect((await t.call("GET", `/v1/sync?since=${since}`, { token: u.token })).status).toBe(400);
  });

  it("lets a slow client finish an upload it refuses, so the 413 arrives", async () => {
    const t = makeApp(db);
    const server = await new Promise<ReturnType<typeof serve>>((res) => {
      const s = serve({ fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s));
    });
    try {
      const size = 3_600_000;
      const result = await new Promise<{ status: number; sent: number }>((resolve, reject) => {
        let sent = 0;
        const req = httpRequest(
          { host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/v1/sync/items/flow/x", method: "PUT", headers: { "Content-Type": "application/json", "Content-Length": size } },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode!, sent }));
          },
        );
        req.on("error", reject);
        const chunk = Buffer.alloc(size / 18, 97);
        const timer = setInterval(() => {
          sent += chunk.length;
          req.write(chunk);
          if (sent >= size) {
            clearInterval(timer);
            req.end();
          }
        }, 60);
      });
      expect(result).toEqual({ status: 413, sent: size });
    } finally {
      server.close();
    }
  });

  it("compresses the public documents", async () => {
    const t = makeApp(db);
    for (const path of ["/v1/openapi.yaml", "/v1/atlas/official"]) {
      const res = await t.app.request(path, { headers: { "Accept-Encoding": "gzip" } });
      expect(res.headers.get("content-encoding"), path).toBe("gzip");
    }
  });
});

describe("limits and retention", () => {
  it("caps the links one account can keep", async () => {
    const t = makeApp(db, { limits: { shares: { maxPerOwner: 3 } } });
    const u = await t.signup();
    const r = await Promise.all(Array.from({ length: 6 }, () => t.call("POST", "/v1/shares", { token: u.token, body: { flow: sampleFlow() } })));
    expect(r.map((x) => x.status).sort()).toEqual([201, 201, 201, 403, 403, 403]);
    expect(r.find((x) => x.status === 403)!.json.error.code).toBe("quota_exceeded");
    const mine = (await t.call("GET", "/v1/shares/mine", { token: u.token })).json.shares;
    expect(mine).toHaveLength(3);
    expect(mine[0]).toMatchObject({ name: "Sample clicker", views: 0 });
    expect((await t.call("DELETE", `/v1/shares/${mine[0].id}`, { token: u.token })).status).toBe(204);
    expect((await t.call("POST", "/v1/shares", { token: u.token, body: { flow: sampleFlow() } })).status).toBe(201);
  });

  it("counts a view when a share is opened, not when only its headers are asked for", async () => {
    const t = makeApp(db);
    const id = (await t.call("POST", "/v1/shares", { body: { flow: sampleFlow() } })).json.share.id as string;
    expect((await t.call("HEAD", `/v1/shares/${id}`)).status).toBe(200);
    expect((await t.call("GET", `/v1/shares/${id}`)).json.share.views).toBe(1);
  });

  it("purges email tokens once they are expired, and only those", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    const count = async () => (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM email_tokens WHERE user_id = ${u.user.id}`)[0]!.n;
    await purgeExpiredEmailTokens(db.sql, new Date());
    expect(await count()).toBe(1);
    await db.sql`UPDATE email_tokens SET expires_at = now() - interval '1 second' WHERE user_id = ${u.user.id}`;
    await purgeExpiredEmailTokens(db.sql, new Date());
    expect(await count()).toBe(0);
  });

  it("keeps reports for a year and operator addresses for 30 days, as the privacy policy says", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    await db.sql`INSERT INTO admin_audit_log (actor_id, actor_email, action, ip, created_at) VALUES
      (${u.user.id}, 'op@example.com', 'old', '203.0.113.1', now() - interval '31 days'), (${u.user.id}, 'op@example.com', 'new', '203.0.113.1', now() - interval '29 days')`;
    expect(await forgetAuditIps(db.sql, new Date())).toBe(1);
    expect((await db.sql<{ action: string; ip: string | null }[]>`SELECT action, ip FROM admin_audit_log WHERE actor_id = ${u.user.id} ORDER BY action`).map((r) => [r.action, r.ip])).toEqual([["new", "203.0.113.1"], ["old", null]]);
    // Two templates of another author, both reported; one report is older than a year.
    const author = await t.signup();
    await db.sql`UPDATE users SET email_verified_at = now() WHERE id IN (${u.user.id}, ${author.user.id})`;
    const ids: string[] = [];
    for (const name of ["One", "Two"]) {
      const r = await t.call("POST", "/v1/atlas/templates", { token: author.token, body: { flow: { ...sampleFlow(), name }, category: "testing", locale: "en" } });
      expect(r.status).toBe(201);
      ids.push(r.json.template.id);
      expect((await t.call("POST", `/v1/atlas/templates/${ids.at(-1)}/reports`, { token: u.token, body: { reason: "spam" } })).status).toBe(202);
    }
    await db.sql`UPDATE atlas_reports SET created_at = now() - interval '366 days' WHERE template_id = ${ids[0]!}`;
    expect(await purgeOldReports(db.sql, new Date())).toBe(1);
    expect((await db.sql<{ template_id: string }[]>`SELECT template_id FROM atlas_reports WHERE reporter_id = ${u.user.id}`).map((r) => r.template_id)).toEqual([ids[1]]);
  });
});

describe("mail", () => {
  it("has every message in every app language, with an intact link and no header injection", () => {
    expect(Object.keys(MAIL_TEXTS).sort()).toEqual([...LOCALE_CODES].sort());
    const link = "https://autoflowmacro.com/app/verify-email#token=afv_x";
    const subjects = new Set<string>();
    for (const l of LOCALE_CODES) {
      const all: MailMessage[] = [verifyEmailMessage("a@example.com", link, l), passwordResetMessage("a@example.com", link, 60, l), passwordChangedMessage("a@example.com", l), accountDeletedMessage("a@example.com", l), purchaseMessage("a@example.com", { orderId: "o-1", period: "year", amount: 7999, currency: "USD", validUntil: new Date("2027-12-26T00:00:00Z"), licenseKey: "AFB-TEST" }, l)];
      for (const m of all) {
        expect(m.subject).toMatch(/^[^\r\n]*AutoFlow[^\r\n]*$/);
        expect(m.text).not.toContain("undefined");
        subjects.add(m.subject);
      }
      // The link stands alone on its line, so mail programs cannot swallow punctuation into it.
      for (const m of all.slice(0, 2)) expect(m.text.split("\n")).toContain(link);
      expect(all[1]!.text).toContain("60");
      expect(all[4]!.text).toContain("AFB-TEST");
      expect(all[4]!.text).toContain("79.99");
      expect(all[0]!.text).toContain(MAIL_TEXTS.en.verify.intro);
    }
    expect(subjects.size).toBe(LOCALE_CODES.length * 5);
    expect(verifyEmailMessage("a@example.com", link, "__proto__").subject).toBe(verifyEmailMessage("a@example.com", link, "en").subject);
  });

  it("writes in the language of the client that signed up", async () => {
    const t = makeApp(db);
    const signup = async (email: string, lang: string, body = {}) => {
      const r = await t.call("POST", "/v1/auth/signup", { headers: { "Accept-Language": lang }, body: { email, password: "correct horse battery", ...body } });
      return [r.json.user.locale, t.mailer.last(email)!.text];
    };
    expect(await signup("ja@example.com", "ja-JP,ja;q=0.9,en;q=0.8")).toEqual(["ja", expect.stringContaining(MAIL_TEXTS.ja.verify.intro)]);
    expect(await signup("tw@example.com", "zh-TW,zh;q=0.9")).toEqual(["zh-TW", expect.stringContaining(MAIL_TEXTS["zh-TW"].verify.intro)]);
    expect((await signup("explicit@example.com", "ja", { locale: "de" }))[0]).toBe("de");
    expect((await signup("junk@example.com", "*;q=x,,<script>"))[0]).toBe("en");
  });

  it("neither delays nor fails the request, and can be waited for at shutdown", async () => {
    let release = () => {};
    const sent: string[] = [];
    const slow = { send: (m: MailMessage) => new Promise<void>((r) => (release = () => (sent.push(m.tag), r()))) };
    const bg = fireAndForget(slow, createLogger("silent"));
    await Promise.race([bg.send(accountDeletedMessage("a@example.com", "en")), sleep(500).then(() => Promise.reject(new Error("blocked")))]);
    let drained = false;
    const drain = bg.drain().then(() => (drained = true));
    await sleep(20);
    expect(drained).toBe(false);
    release();
    await drain;
    expect(sent).toEqual(["account_deleted"]);
    const failing = fireAndForget({ send: () => Promise.reject(new Error("bounce")) }, createLogger("silent"));
    await failing.send(accountDeletedMessage("a@example.com", "en"));
    await failing.drain();
  });

  it("retries rate limits, provider errors and lost connections with one idempotency key, not refusals", async () => {
    const run = async (answers: (number | Error)[]) => {
      const keys: string[] = [];
      const f = (async (_u: unknown, init: RequestInit) => {
        keys.push((init.headers as Record<string, string>)["Idempotency-Key"]!);
        const a = answers.shift()!;
        if (a instanceof Error) throw a;
        return new Response("{}", { status: a });
      }) as typeof fetch;
      const ok = await new ResendMailer("re_x", "a@example.com", createLogger("silent"), f, 1).send(accountDeletedMessage("a@example.com", "en")).then(
        () => true,
        () => false,
      );
      return { ok, tries: keys.length, distinct: new Set(keys).size };
    };
    expect(await run([429, new Error("reset"), 200])).toEqual({ ok: true, tries: 3, distinct: 1 });
    expect(await run([500, 503, 500])).toEqual({ ok: false, tries: 3, distinct: 1 });
    expect(await run([422])).toEqual({ ok: false, tries: 1, distinct: 1 });
  });
});

describe("relay", () => {
  it("stops the provider call when the client goes away", async () => {
    let upstreamAborted = false;
    let started = () => {};
    const running = new Promise<void>((r) => (started = r));
    const t = makeApp(db, {
      fetch: ((_u: unknown, init: RequestInit) =>
        new Promise((_res, rej) => {
          started();
          init.signal!.addEventListener("abort", () => {
            upstreamAborted = true;
            rej(init.signal!.reason);
          });
        })) as typeof fetch,
    });
    const u = await t.signup();
    const client = new AbortController();
    const res = t.app.request("/v1/ai/relay", {
      method: "POST",
      signal: client.signal,
      headers: { Authorization: `Bearer ${u.token}`, "Content-Type": "application/json", "X-Provider-Key": "sk-test-0123456789abcdef", "X-Forwarded-For": "198.51.100.9" },
      body: JSON.stringify({ provider: "openai", path: "/v1/chat/completions", body: {} }),
    });
    await running;
    client.abort();
    await res;
    expect(upstreamAborted).toBe(true);
  });
});
