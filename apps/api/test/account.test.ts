import { describe, expect, it } from "vitest";
import { markOrderFailed } from "../src/db/billing.js";
import { b64, makeApp, sampleFlow, useTestDb } from "./helpers.js";

const db = useTestDb();

const TABLES_WITH_USER = [
  ["sessions", "user_id"],
  ["devices", "user_id"],
  ["email_tokens", "user_id"],
  ["items", "user_id"],
  ["atlas_templates", "author_id"],
  ["atlas_ratings", "user_id"],
  ["atlas_reports", "reporter_id"],
  ["atlas_installs", "user_id"],
  ["shares", "owner_id"],
] as const;

async function countRows(userId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [table, col] of TABLES_WITH_USER) {
    const [r] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${db.sql(table)} WHERE ${db.sql(col)} = ${userId}`;
    out[table] = r!.n;
  }
  return out;
}

async function populate(t: ReturnType<typeof makeApp>) {
  const u = await t.signup({ verified: true, displayName: "Export Me" });
  const other = await t.signup({ verified: true });
  await t.call("POST", "/v1/devices", { token: u.token, body: { name: "Laptop", platform: "windows", appVersion: "1.0.0" } });
  await t.call("PUT", "/v1/sync/items/flow/f1", { token: u.token, body: { ciphertext: b64(32), iv: b64(12), contentHash: "b".repeat(64) }, headers: { "If-Match": "0" } });
  const mine = (await t.call("POST", "/v1/atlas/templates", { token: u.token, body: { flow: sampleFlow({ name: "Mine to export" }), category: "testing" } })).json.template.id;
  const theirs = (await t.call("POST", "/v1/atlas/templates", { token: other.token, body: { flow: sampleFlow({ name: "Theirs" }), category: "testing" } })).json.template.id;
  await t.call("PUT", `/v1/atlas/templates/${theirs}/rating`, { token: u.token, body: { stars: 4 } });
  await t.call("POST", `/v1/atlas/templates/${theirs}/reports`, { token: u.token, body: { reason: "broken", details: "does nothing" } });
  await t.call("POST", `/v1/atlas/templates/${theirs}/install`, { token: u.token });
  await t.call("PUT", `/v1/atlas/templates/${mine}/rating`, { token: other.token, body: { stars: 5 } });
  await t.call("POST", "/v1/shares", { token: u.token, body: { flow: sampleFlow({ name: "My share" }) } });
  return { u, other, mine, theirs };
}

describe("data export", () => {
  it("returns every piece of user data as JSON", async () => {
    const t = makeApp(db);
    const { u, mine, theirs } = await populate(t);
    const r = await t.call("GET", "/v1/me/export", { token: u.token });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="autoflow-export-\d{4}-\d{2}-\d{2}\.json"$/);
    const e = r.json;
    expect(e).toMatchObject({ format: "autoflow.account-export", version: 1, user: { email: u.email, displayName: "Export Me", emailVerified: true } });
    expect(e.sessions).toHaveLength(1);
    expect(e.sessions[0].current).toBe(true);
    expect(JSON.stringify(e)).not.toContain(u.token);
    expect(JSON.stringify(e)).not.toMatch(/password_?hash|scrypt\$/i);
    expect(e.devices[0]).toMatchObject({ name: "Laptop", platform: "windows" });
    expect(e.syncItems).toHaveLength(1);
    expect(e.syncItems[0].ciphertext).toBeTruthy();
    expect(e.atlas.templates.map((x: { id: string }) => x.id)).toEqual([mine]);
    expect(e.atlas.templates[0].flow.name).toBe("Mine to export");
    expect(e.atlas.ratings).toEqual([expect.objectContaining({ templateId: theirs, stars: 4 })]);
    expect(e.atlas.reports).toEqual([expect.objectContaining({ templateId: theirs, reason: "broken", details: "does nothing" })]);
    expect(e.atlas.installs).toEqual([expect.objectContaining({ templateId: theirs })]);
    expect(e.shares[0].flow.name).toBe("My share");
    expect((await t.call("GET", "/v1/me/export")).status).toBe(401);
  });
});

describe("account deletion", () => {
  it("takes the address out of unpaid orders, the audit log and key notes, and leaves payment records and other people alone", async () => {
    const t = makeApp(db);
    const op = await t.signup({ email: t.config.adminEmails[0], verified: true });
    const u = await t.signup({ email: "Kim.Buyer@Example.com" });
    const other = await t.signup({ email: "old.kim.buyer@example.com" });
    const order = async (status: string, reason: string | null) => {
      const [r] = await db.sql<{ id: string }[]>`
        INSERT INTO orders (user_id, buyer_email, provider, provider_payment_id, plan, period, amount, currency, status, failure_reason, raw)
        VALUES (${u.user.id}, ${u.email}, 'portone', ${`af-${status}-${reason}`}, 'business', 'month', 9900, 'KRW', ${status}, ${reason}, ${db.sql.json({ customer: { email: u.email } })}) RETURNING id`;
      return r!.id;
    };
    const unpaid = [await order("cancelled", "expired"), await order("cancelled", "cancelled_by_user"), await order("failed", "provider_failed"), await order("pending", null)];
    const kept = [await order("paid", null), await order("failed", "amount_mismatch"), await order("failed", "amount_mismatch_refunded"), await order("pending", "settle_failed")];
    const grant = (email: string, note: string) => t.call("POST", "/v1/admin/billing/entitlements", { token: op.token, body: { email, action: "grant", months: 1, note } });
    expect((await grant(u.email, "asked by kim.buyer@example.com, cc old.kim.buyer@example.com")).status).toBe(200);
    expect((await grant(other.email, "colleague of Kim.Buyer@Example.com.")).status).toBe(200);
    expect((await t.call("POST", "/v1/admin/billing/license-keys", { token: op.token, body: { period: "month", count: 1, note: "for KIM.BUYER@example.com" } })).status).toBe(201);

    expect((await t.call("DELETE", "/v1/me", { token: u.token, body: { password: u.password } })).status).toBe(204);

    const alias = `deleted-user:${u.user.id.slice(0, 8)}`;
    const orders = Object.fromEntries((await db.sql<{ id: string; buyer_email: string; raw: unknown }[]>`SELECT id, buyer_email, raw FROM orders WHERE id IN ${db.sql([...unpaid, ...kept])}`).map((r) => [r.id, [r.buyer_email, r.raw]]));
    for (const id of unpaid) expect(orders[id]).toEqual([alias, null]);
    for (const id of kept) expect(orders[id]).toEqual([u.email, { customer: { email: u.email } }]);
    const log = (await t.call("GET", "/v1/admin/billing/audit", { token: op.token })).json.entries as { action: string; target: string | null; details: { note: string; userId?: string } }[];
    expect(log.map((e) => [e.target, e.details.note])).toEqual([
      [null, `for ${alias}`],
      [other.email, `colleague of ${alias}.`],
      [alias, `asked by ${alias}, cc ${other.email}`],
    ]);
    expect(log[2]!.details.userId).toBe(u.user.id);
    expect((await db.sql`SELECT note FROM license_keys`)[0]).toEqual({ note: `for ${alias}` });
    // Nowhere else either (payment records aside).
    for (const table of ["users", "admin_audit_log", "license_keys", "email_tokens", "app_settings"])
      expect(await db.sql`SELECT 1 FROM ${db.sql(table)} x WHERE x::text ~* '(^|[^.])kim\\.buyer@example\\.com'`, table).toHaveLength(0);

    // The window that was still open fails at the provider: its answer names the buyer again.
    await markOrderFailed(db.sql, unpaid[3]!, "failed", "provider_failed", { customer: { email: u.email } });
    expect((await db.sql`SELECT buyer_email, raw, status FROM orders WHERE id = ${unpaid[3]!}`)[0]).toEqual({ buyer_email: "deleted-user", raw: null, status: "failed" });
  });

  it("does not break on an address or note at the limits", async () => {
    const t = makeApp(db);
    const u = await t.signup({ email: "a+b@x.co" });
    await db.sql`INSERT INTO license_keys (key_hash, key_hint, period, note) VALUES (${"0".repeat(64)}, 'ABCD', 'month', ${`${"x".repeat(291)} a+b@x.co`})`;
    expect((await t.call("DELETE", "/v1/me", { token: u.token, body: { password: u.password } })).status).toBe(204);
    expect((await db.sql<{ note: string }[]>`SELECT note FROM license_keys WHERE key_hint = 'ABCD'`)[0]!.note).toMatch(/^x{291} deleted-$/);
  });

  it("requires the password and cascades every user-owned row", async () => {
    const t = makeApp(db);
    const { u, other, mine, theirs } = await populate(t);
    const before = await countRows(u.user.id);
    for (const [table] of TABLES_WITH_USER) expect(before[table], table).toBeGreaterThan(0);

    const wrong = await t.call("DELETE", "/v1/me", { token: u.token, body: { password: "not my password" } });
    expect(wrong.status).toBe(401);
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(200);

    const del = await t.call("DELETE", "/v1/me", { token: u.token, body: { password: u.password } });
    expect(del.status).toBe(204);
    expect(await countRows(u.user.id)).toEqual(Object.fromEntries(TABLES_WITH_USER.map(([table]) => [table, 0])));
    expect((await db.sql`SELECT 1 FROM users WHERE id = ${u.user.id}`).length).toBe(0);

    // Their session is gone, the email is free again, and other users' data is intact.
    expect((await t.call("GET", "/v1/me", { token: u.token })).status).toBe(401);
    expect((await t.call("POST", "/v1/auth/login", { body: { email: u.email, password: u.password } })).status).toBe(401);
    expect((await t.call("GET", `/v1/atlas/templates/${mine}`)).status).toBe(404);
    const theirsAfter = await t.call("GET", `/v1/atlas/templates/${theirs}`);
    expect(theirsAfter.status).toBe(200);
    // The deleted user's 4-star rating no longer counts.
    expect(theirsAfter.json.template.rating).toEqual({ average: null, count: 0 });
    expect((await t.call("GET", "/v1/me", { token: other.token })).status).toBe(200);
    expect(t.mailer.last(u.email, "account_deleted")).toBeDefined();

    expect((await t.call("POST", "/v1/auth/signup", { body: { email: u.email, password: "a whole new passphrase" } })).status).toBe(201);
  });
});
