import { createHash } from "crypto";
import type { ClientConfig, Pool, PoolClient } from "pg";
import type { PostgresBackendConfig } from "../config";

/** Give up on an unreachable server instead of hanging the caller. */
export const PG_CONNECT_TIMEOUT_MS = 10_000;

/** How long schema DDL may wait for a lock held by another transaction. */
export const PG_SCHEMA_LOCK_TIMEOUT_MS = 10_000;

/**
 * How long the server keeps one of our write transactions open while waiting
 * for the client. If the client vanishes mid-transaction (laptop asleep,
 * network change), the server never sees the connection close and would
 * otherwise hold the transaction's locks for hours.
 */
export const PG_IDLE_TX_TIMEOUT_MS = 60_000;

const SCHEMA_TABLES = ["chunks", "sessions_meta", "messages", "tool_calls"];
const LOCK_NOT_AVAILABLE = "55P03";

export async function createPool(
  config: PostgresBackendConfig,
  max: number,
  connectTimeoutMs = PG_CONNECT_TIMEOUT_MS,
): Promise<Pool> {
  // Lazy-load pg to avoid requiring it when using SQLite
  const pg = await import("pg");

  // Set on each client, not on the pool: there it would also limit how long a
  // query may queue for a free connection, failing slow parallel queries.
  class TimedClient extends pg.Client {
    constructor(clientConfig?: ClientConfig) {
      super({ ...clientConfig, connectionTimeoutMillis: connectTimeoutMs });
    }
  }

  const pool = new pg.Pool({
    connectionString: config.connectionString,
    ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
    max,
    keepAlive: true,
    Client: TimedClient,
  });
  // A pooled connection dropped while idle must not crash long-lived servers.
  pool.on("error", (err) => {
    console.error(`PostgreSQL connection lost: ${err.message}`);
  });
  return pool;
}

/**
 * Runs `fn` in a transaction the server aborts if we disappear.
 *
 * SET LOCAL rather than a connection-level setting: it also holds behind
 * transaction-mode poolers, which may reject or leak session settings.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  idleTimeoutMs = PG_IDLE_TX_TIMEOUT_MS,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  // Without a listener, a connection lost between two queries would crash the process.
  const onError = (err: Error) => { broken = err; };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${idleTimeoutMs}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      // Connection is gone: keep the original error and discard the client.
      broken = broken ?? (rollbackErr as Error);
    }
    throw e;
  } finally {
    client.removeListener("error", onError);
    client.release(broken);
  }
}

async function isSchemaCurrent(client: PoolClient, fingerprint: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT to_regclass('csm_schema_versions') IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) t WHERE to_regclass(t) IS NULL) AS ready`,
    [SCHEMA_TABLES],
  );
  if (!rows[0].ready) return false;
  const { rowCount } = await client.query(
    "SELECT 1 FROM csm_schema_versions WHERE fingerprint = $1",
    [fingerprint],
  );
  return (rowCount ?? 0) > 0;
}

async function describeIdleTransactions(pool: Pool): Promise<string> {
  try {
    const { rows } = await pool.query(`
      SELECT pid, client_addr::text AS addr,
             floor(extract(epoch FROM now() - xact_start) / 60)::int AS minutes
      FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'
      ORDER BY xact_start LIMIT 3`);
    if (rows.length === 0) return "";
    return " Idle open transactions: " + rows
      .map((r) => `pid ${r.pid} (${r.addr ?? "local"}, open for ${r.minutes} min)`)
      .join(", ") + ". An abandoned one can be ended with SELECT pg_terminate_backend(<pid>).";
  } catch {
    return "";
  }
}

/**
 * Applies the schema DDL once per schema version.
 *
 * Even when there is nothing to create, `CREATE INDEX IF NOT EXISTS` takes a
 * lock that conflicts with writers, so running it on every start let a single
 * stuck writer hang every process. Fingerprints accumulate so that machines on
 * different versions do not keep re-applying each other's schema.
 */
export async function ensureSchema(
  pool: Pool,
  ddl: string,
  lockTimeoutMs = PG_SCHEMA_LOCK_TIMEOUT_MS,
): Promise<void> {
  const fingerprint = createHash("sha256").update(ddl).digest("hex");

  const client = await pool.connect();
  try {
    if (await isSchemaCurrent(client, fingerprint)) return;
  } finally {
    client.release();
  }

  try {
    await withTransaction(pool, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
      // Serialise concurrent first starts, then re-check.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('code-session-memory:schema'))");
      if (await isSchemaCurrent(tx, fingerprint)) return;
      await tx.query(ddl);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS csm_schema_versions (
          fingerprint TEXT PRIMARY KEY,
          applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      await tx.query(
        "INSERT INTO csm_schema_versions (fingerprint) VALUES ($1) ON CONFLICT DO NOTHING",
        [fingerprint],
      );
    });
  } catch (e) {
    if ((e as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw e;
    throw new Error(
      `PostgreSQL schema setup gave up after waiting ${lockTimeoutMs / 1000}s for a lock ` +
      `held by another transaction.${await describeIdleTransactions(pool)}`,
    );
  }
}
