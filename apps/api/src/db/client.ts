/**
 * PostgreSQL client (porsager/postgres). All queries use tagged templates, which are always
 * sent as parameterized statements — there is no string-built SQL in this codebase.
 */
import postgres from "postgres";
import { within } from "../lib/within.js";

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
/** Either the pool or a transaction — repository functions accept both. */
export type Db = Sql | Tx;

export interface DbOptions {
  max?: number;
  /** Seconds a connection may stay idle before it is closed. */
  idleTimeout?: number;
}

export function createDb(url: string, opts: DbOptions = {}): Sql {
  return postgres(url, {
    max: opts.max ?? 10,
    idle_timeout: opts.idleTimeout ?? 30,
    connect_timeout: 10,
    // TCP keepalive after 10 s of silence (the library default, 60 s, is longer than idle_timeout, so an idle pooled
    // connection was never probed): a connection the network dropped without telling us is noticed and closed while
    // it sits in the pool, instead of by the next request that picks it up.
    keep_alive: 10,
    // Suppress NOTICE output (e.g. "relation already exists, skipping").
    onnotice: () => {},
    // A statement or a forgotten transaction may not hold one of the few connections for minutes when the database is
    // slow (2026-12-22: its disk stalled for up to 190 s and requests waited 85 s). Migrations lift the first limit.
    connection: { application_name: "autoflow-api", statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 },
  });
}

/**
 * The pooled connection died under the query (reset by the network or the database restarting). postgres.js drops
 * that connection, so the next query gets a fresh one. Not CONNECTION_DESTROYED: that is our own `sql.end()`.
 */
export function isDroppedConnection(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "CONNECTION_CLOSED";
}

/**
 * Runs `fn` again once when its connection was dropped (production saw ~2 ECONNRESET a day, each a 503).
 * Only for work that is safe to repeat: reads, and writes whose second run changes nothing (a DELETE by key, an
 * UPDATE to the same values). Never wrap counters or anything that sends mail or charges money.
 */
export async function retryOnDrop<T>(fn: () => Promise<T>, waitMs = 50): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isDroppedConnection(err)) throw err;
    // postgres.js rejects the query on the socket's "error" but frees the connection only on its "close", which comes
    // after. Retried at once, the query can be queued on the dead connection when the pool has no other free slot,
    // and then never settles (seen with max: 1 in test/db-retry.test.ts). A short pause lets the pool drop it first.
    await new Promise((r) => setTimeout(r, waitMs));
    return fn();
  }
}

export async function pingDb(sql: Sql, waitMs = 5_000): Promise<boolean> {
  try {
    return (await within(sql`SELECT 1`.then(() => true), waitMs)) ?? false;
  } catch {
    return false;
  }
}
