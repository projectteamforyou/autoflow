/**
 * A pooled connection the network dropped silently (production: ~2 ECONNRESET a day, each a 503) is met by the
 * next query that writes to it. The proxy below forwards to the test database until `dropNext()`, after which the
 * next bytes the API sends on an open connection are answered with a TCP reset — what production logged.
 * The pool has one connection, so a retry that reused the dead connection would hang (see retryOnDrop).
 */
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { isDroppedConnection, retryOnDrop, type Sql } from "../src/db/client.js";
import { makeApp, useTestDb, type TestDb } from "./helpers.js";

const db = useTestDb();

function resettingProxy(target: URL) {
  const open = new Set<net.Socket>();
  let armed = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("data", (d) => {
      if (armed) {
        armed = false;
        upstream.destroy();
        client.resetAndDestroy();
        return;
      }
      upstream.write(d);
    });
    upstream.on("data", (d) => {
      if (client.writable) client.write(d);
    });
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return {
    dropNext: () => (armed = true),
    listen: () => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port))),
    close: () => {
      for (const s of open) s.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("dropped pooled connection", () => {
  let proxy: ReturnType<typeof resettingProxy>;
  let sql: Sql;
  let viaProxy: TestDb;

  beforeAll(async () => {
    proxy = resettingProxy(new URL(db.url));
    const u = new URL(db.url);
    u.hostname = "127.0.0.1";
    u.port = String(await proxy.listen());
    sql = postgres(u.toString(), { max: 1, onnotice: () => {} });
    viaProxy = { sql, url: u.toString() };
  });
  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await proxy?.close();
  });

  it("fails the query with ECONNRESET without a retry, and succeeds with one", async () => {
    await sql`SELECT 1`;
    proxy.dropNext();
    const err = await sql`SELECT 1`.then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as { code?: string }).code).toBe("ECONNRESET");
    expect(isDroppedConnection(err)).toBe(true);
    await settle();

    await sql`SELECT 1`;
    proxy.dropNext();
    const rows = await retryOnDrop(async () => sql<{ n: number }[]>`SELECT 2 AS n`);
    expect(rows[0]!.n).toBe(2);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    await expect(
      retryOnDrop(async () => {
        calls++;
        throw Object.assign(new Error("boom"), { code: "23505" });
      }),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });

  it("a signed-in request and the leave beacon survive a dropped connection instead of answering 503", async () => {
    const t = makeApp(viaProxy);
    const { token } = await t.signup();
    proxy.dropNext();
    expect((await t.call("GET", "/v1/me", { token })).status).toBe(200);

    const sid = "tab_0000000000000001";
    expect((await t.call("POST", "/v1/stats/hit", { body: { sid, surface: "site", newVisit: true } })).status).toBe(204);
    proxy.dropNext();
    expect((await t.call("POST", "/v1/stats/leave", { body: { sid } })).status).toBe(204);
    expect((await sql`SELECT 1 FROM stats_presence WHERE session_id = ${sid}`).length).toBe(0);
  });
});
