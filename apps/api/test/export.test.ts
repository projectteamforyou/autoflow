/** The account export is streamed: one free account could take 600 MB of memory with four parallel downloads. */
import { connect, type AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { b64, makeApp, sampleFlow, useTestDb, type AppOptions, type TestApp } from "./helpers.js";

const db = useTestDb();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const open: Server[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/** The app on a real socket: disconnects, back-pressure and broken responses do not exist in `app.request`. */
async function online(opts: AppOptions = {}) {
  const lines: { msg: string; reason?: string; error?: string }[] = [];
  const t = makeApp(db, { logger: createLogger("info", {}, (l) => void lines.push(JSON.parse(l))), ...opts });
  const server = serve({ fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  open.push(server);
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", r)));
  const { port } = server.address() as AddressInfo;
  const get = (token: string) => fetch(`http://127.0.0.1:${port}/v1/me/export`, { headers: { Authorization: `Bearer ${token}` } });
  return { t, port, lines, get };
}

/** Sends the request, waits for the answer to begin and then stops reading: only what the kernel buffers still arrives. */
async function stalled(port: number, token: string) {
  const s = connect(port, "127.0.0.1");
  s.on("error", () => undefined);
  const begun = new Promise<string>((r) => s.once("data", (d) => (s.pause(), r(d.toString("latin1")))));
  s.write(`GET /v1/me/export HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  expect(await begun).toMatch(/^HTTP\/1\.1 200 /);
  return s;
}

/** Written past the API: only the size matters. */
async function fill(t: TestApp, items: number, bytes: number) {
  const u = await t.signup();
  const body = "A".repeat(Math.ceil(bytes / 3) * 4);
  for (let i = 0; i < items; i++)
    await db.sql`INSERT INTO items (user_id, kind, item_id, ciphertext, iv, content_hash, revision, size_bytes, seq)
      VALUES (${u.user.id}, 'flow', ${`big${String(i).padStart(4, "0")}`}, ${body}, 'AAAAAAAAAAAAAAAA', ${"a".repeat(64)}, 1, ${bytes}, nextval('item_seq'))`;
  return u;
}

describe("streamed export", () => {
  it("is one complete document, whatever the number and size of items, templates and links", async () => {
    const { t, get } = await online();
    const u = await t.signup({ verified: true });
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) {
      const kind = i % 3 ? "flow" : "profile";
      ids.push(`${kind}/i${i}`);
      // Every 60th item alone exceeds a page.
      const ciphertext = b64(i % 60 ? 30 : 1_500_000);
      expect((await t.call("PUT", `/v1/sync/items/${kind}/i${i}`, { token: u.token, headers: { "If-Match": "0" }, body: { ciphertext, iv: b64(12), contentHash: "b".repeat(64) } })).status).toBe(201);
    }
    await t.call("DELETE", "/v1/sync/items/flow/i1", { token: u.token, headers: { "If-Match": "1" } });
    const names = ["한글 🎉 이름", 'quote " and \\ backslash', "third"];
    for (const name of names) await t.call("POST", "/v1/atlas/templates", { token: u.token, body: { flow: sampleFlow({ name }), category: "testing" } });
    for (let i = 0; i < 9; i++) await t.call("POST", "/v1/shares", { token: u.token, body: { flow: sampleFlow({ name: `link ${i} 🎉` }) } });

    const r = await get(u.token);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="autoflow-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const e = (await r.json()) as any;
    expect(Object.keys(e)).toEqual(["format", "version", "exportedAt", "note", "user", "sessions", "devices", "syncItems", "atlas", "shares", "billing"]);
    expect(Object.keys(e.atlas)).toEqual(["templates", "ratings", "reports", "installs"]);
    expect(e.syncItems.map((i: any) => `${i.kind}/${i.id}`).sort()).toEqual([...ids].sort());
    expect(e.syncItems.find((i: any) => i.id === "i1")).toMatchObject({ deleted: true, ciphertext: null });
    expect(e.syncItems.find((i: any) => i.id === "i60").ciphertext).toHaveLength(2_000_000);
    expect(e.atlas.templates.map((x: any) => x.flow.name)).toEqual([...names].reverse());
    expect(e.shares.map((x: any) => x.flow.name)).toEqual(Array.from({ length: 9 }, (_, i) => `link ${8 - i} 🎉`));
  });

  it("is valid JSON for an account that has nothing, and HEAD takes no place", async () => {
    const t = makeApp(db);
    const u = await t.signup();
    for (let i = 0; i < 3; i++) expect((await t.call("HEAD", "/v1/me/export", { token: u.token })).status).toBe(200);
    expect((await t.call("GET", "/v1/me/export", { token: u.token })).json).toMatchObject({ syncItems: [], atlas: { templates: [], ratings: [] }, shares: [], billing: { entitlement: null, orders: [] } });
  });

  it("allows one per account and a few per server, and frees the place when the client goes away", async () => {
    const { t, port, get, lines } = await online({ limits: { export: { maxConcurrent: 2 } } });
    const [a, b, c] = [await fill(t, 12, 2_000_000), await fill(t, 12, 2_000_000), await t.signup()];
    const first = await stalled(port, a.token);
    const again = await t.call("GET", "/v1/me/export", { token: a.token });
    expect(again.status).toBe(429);
    expect(again.json.error).toMatchObject({ code: "rate_limited", details: { retryAfterSeconds: 30 } });
    expect(again.headers.get("retry-after")).toBe("30");

    const second = await stalled(port, b.token);
    expect((await t.call("GET", "/v1/me/export", { token: c.token })).status).toBe(429);
    first.destroy();
    await expect.poll(async () => (await t.call("GET", "/v1/me/export", { token: c.token })).status, { timeout: 5_000 }).toBe(200);
    // The same account again, this time to the end.
    const done = await get(a.token);
    expect(((await done.json()) as any).syncItems).toHaveLength(12);
    second.destroy();
    await expect.poll(async () => (await t.call("GET", "/v1/me/export", { token: b.token })).status, { timeout: 5_000 }).toBe(200);
    expect(lines.filter((l) => l.msg === "http.unhandled_error")).toEqual([]);
  });

  it("does not let a client that stops reading hold its place", async () => {
    const { t, port, lines } = await online({ limits: { export: { maxConcurrent: 1, idleMs: 300 } } });
    const [a, b] = [await fill(t, 12, 2_000_000), await t.signup()];
    const s = await stalled(port, a.token);
    expect((await t.call("GET", "/v1/me/export", { token: b.token })).status).toBe(429);
    await expect.poll(async () => (await t.call("GET", "/v1/me/export", { token: b.token })).status, { timeout: 5_000 }).toBe(200);
    expect(lines.find((l) => l.msg === "account.export_broken_off")).toMatchObject({ reason: "stalled" });
    s.destroy();
  });

  it("breaks the connection off when the database fails midway, and answers 5xx when it fails before", async () => {
    const { t, get, lines } = await online();
    const u = await fill(t, 6, 1_500_000);
    const real = t.deps.sql;
    let pages = 0;
    const failAt = (n: number) => {
      pages = 0;
      t.deps.sql = new Proxy(real, {
        apply(target, self, args: [TemplateStringsArray, ...unknown[]]) {
          if (Array.isArray(args[0]) && args[0].join("?").includes("sum(size_bytes) OVER") && ++pages === n) return Promise.reject(new Error("disk on fire"));
          return Reflect.apply(target, self, args);
        },
      });
    };
    // In the very first piece as well: the adapter must not take it for the end of the document.
    for (const n of [1, 4]) {
      failAt(n);
      const r = await get(u.token);
      expect(r.status).toBe(200);
      await expect(r.text(), `page ${n}`).rejects.toThrow();
      expect(lines.filter((l) => l.msg === "account.export_broken_off").at(-1)).toMatchObject({ reason: "failed", error: "disk on fire" });
    }
    t.deps.sql = new Proxy(real, {
      apply(target, self, args: [TemplateStringsArray, ...unknown[]]) {
        if (Array.isArray(args[0]) && args[0].join("?").includes("FROM devices")) return Promise.reject(new Error("disk on fire"));
        return Reflect.apply(target, self, args);
      },
    });
    expect((await get(u.token)).status).toBe(500);
    t.deps.sql = real;
    // Neither failure kept the place.
    expect(((await (await get(u.token)).json()) as any).syncItems).toHaveLength(6);
  });

  it("reads on only as fast as the client takes it", async () => {
    const { t, port } = await online();
    const u = await fill(t, 25, 2_000_000);
    const real = t.deps.sql;
    let pages = 0;
    t.deps.sql = new Proxy(real, {
      apply(target, self, args: [TemplateStringsArray, ...unknown[]]) {
        if (Array.isArray(args[0]) && args[0].join("?").includes("sum(size_bytes) OVER")) pages++;
        return Reflect.apply(target, self, args);
      },
    });
    const s = await stalled(port, u.token);
    await sleep(500);
    // Two or three pages sit in the socket buffers; the other twenty items are still in the database.
    expect(pages).toBeGreaterThan(0);
    expect(pages).toBeLessThan(8);
    s.destroy();
  });
});
