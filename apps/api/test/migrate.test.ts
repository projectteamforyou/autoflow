import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { describe, expect, inject, it } from "vitest";
import { loadMigrations, migrate } from "../src/db/migrate.js";
import { useTestDb } from "./helpers.js";

const db = useTestDb();

describe("migrator", () => {
  it("records applied migrations and is idempotent, also under concurrent starts", async () => {
    const rows = await db.sql<{ version: string }[]>`SELECT version FROM schema_migrations ORDER BY version`;
    expect(rows.map((r) => r.version)).toEqual((await loadMigrations()).map((m) => m.version));
    const results = await Promise.all([migrate(db.sql), migrate(db.sql), migrate(db.sql)]);
    expect(results).toEqual([[], [], []]);
  });

  it("creates the housekeeping indexes", async () => {
    const rows = await db.sql<{ indexname: string; indexdef: string }[]>`SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('sessions_revoked_idx', 'orders_status_created_idx') ORDER BY indexname`;
    expect(rows.map((r) => r.indexname)).toEqual(["orders_status_created_idx", "sessions_revoked_idx"]);
    expect(rows[1]!.indexdef).toMatch(/WHERE \(revoked_at IS NOT NULL\)/);
  });

  it("applies new files in order and refuses edited ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "af-mig-"));
    try {
      const existing = await loadMigrations();
      for (const m of existing) writeFileSync(join(dir, `${m.version}.sql`), m.sql);
      writeFileSync(join(dir, "999_test_extra.sql"), "CREATE TABLE migrate_probe (id int);");
      writeFileSync(join(dir, "README.md"), "ignored");
      expect(await migrate(db.sql, undefined, dir)).toEqual(["999_test_extra"]);
      expect(await migrate(db.sql, undefined, dir)).toEqual([]);
      writeFileSync(join(dir, "999_test_extra.sql"), "CREATE TABLE migrate_probe (id bigint);");
      await expect(migrate(db.sql, undefined, dir)).rejects.toThrow(/modified/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back a failing migration completely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "af-mig-"));
    try {
      for (const m of await loadMigrations()) writeFileSync(join(dir, `${m.version}.sql`), m.sql);
      writeFileSync(join(dir, "998_half.sql"), "CREATE TABLE half_applied (id int); SELECT * FROM does_not_exist;");
      await expect(migrate(db.sql, undefined, dir)).rejects.toThrow();
      const [r] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'half_applied'`;
      expect(r!.n).toBe(0);
      expect((await db.sql`SELECT 1 FROM schema_migrations WHERE version = '998_half'`).length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades from every earlier version with data in place, to the same schema as a fresh database", async () => {
    const all = await loadMigrations();
    const admin = postgres(inject("adminDatabaseUrl"), { max: 1, onnotice: () => {} });
    const shape = (sql: postgres.Sql) => sql`
      SELECT 'c' AS k, table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS v FROM information_schema.columns WHERE table_schema = 'public'
      UNION ALL SELECT 'i', indexdef FROM pg_indexes WHERE schemaname = 'public'
      UNION ALL SELECT 'x', conrelid::regclass || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      ORDER BY 1, 2`.then((r) => r.map((x) => `${x.k} ${x.v}`).filter((x) => !x.includes("migrate_probe"))); // an earlier case's table
    const fresh = await shape(db.sql as unknown as postgres.Sql);
    try {
      for (let n = 1; n < all.length; n++) {
        const name = `up_${randomBytes(6).toString("hex")}`;
        const dir = mkdtempSync(join(tmpdir(), "af-mig-"));
        await admin.unsafe(`CREATE DATABASE ${name}`);
        const url = new URL(inject("adminDatabaseUrl"));
        url.pathname = `/${name}`;
        const sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
        try {
          for (const m of all.slice(0, n)) writeFileSync(join(dir, `${m.version}.sql`), m.sql);
          await migrate(sql, undefined, dir);
          await sql`INSERT INTO users (email, email_normalized, password_hash) SELECT 'u' || i, 'u' || i, 'x' FROM generate_series(1, 3) i`;
          await sql`INSERT INTO atlas_templates (id, author_id, name, category, platforms, flow, content_hash, risk_level, risk_score) SELECT 'ABCDEFGHIJ', id, 'n', 'office', '{web}', '{}', 'h', 'low', 1 FROM users LIMIT 1`;
          await sql`INSERT INTO atlas_ratings (template_id, user_id, stars) SELECT 'ABCDEFGHIJ', id, 4 FROM users`;
          // What the old trigger left behind when votes overlapped (until 008).
          if (all[n - 1]!.version < "008") await sql`UPDATE atlas_templates SET rating_sum = 4, rating_count = 1`;
          expect(await migrate(sql), `from ${all[n - 1]!.version}`).toEqual(all.slice(n).map((m) => m.version));
          expect(await shape(sql)).toEqual(fresh);
          expect([...(await sql`SELECT rating_sum, rating_count FROM atlas_templates`)]).toEqual([{ rating_sum: 12, rating_count: 3 }]);
        } finally {
          await sql.end({ timeout: 5 });
          await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      await admin.end();
    }
  });
});
