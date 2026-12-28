/**
 * Postgres session safety: a writer that vanished mid-transaction must not hang
 * every later start (web UI, MCP server, hooks).
 *
 * Needs a throwaway PostgreSQL database, never the configured backend:
 *   docker run -d --rm -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17
 *   CSM_TEST_PG_URL=postgresql://postgres:test@127.0.0.1:55432/postgres npx vitest run tests/pg-session.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { Client, type Pool } from "pg";
import { createPool, ensureSchema, withTransaction } from "../src/providers/pg-session";
import { getMigrationsSQL, getSchemaSQL } from "../src/providers/pg-schema";

const url = process.env.CSM_TEST_PG_URL;
const root = path.join(__dirname, "..");

// Plain-Postgres subset of the schema, so no pgvector image is needed.
const DDL = ["chunks", "sessions_meta", "messages", "tool_calls"]
  .map((t) => `CREATE TABLE IF NOT EXISTS ${t} (id TEXT);
               CREATE INDEX IF NOT EXISTS idx_test_${t} ON ${t}(id);`)
  .join("\n");

it("fails instead of hanging when the server accepts but never answers", async () => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => { sockets.push(s); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const pool = await createPool(
    { backend: "postgres", connectionString: `postgresql://u:p@127.0.0.1:${port}/x` }, 1, 200);
  try {
    await expect(pool.query("SELECT 1")).rejects.toThrow(/timeout/i);
  } finally {
    await pool.end();
    sockets.forEach((s) => s.destroy());
    server.close();
  }
});

describe.skipIf(!url)("with PostgreSQL", () => {
  let pool: Pool;
  let orphan: Client;
  let home: string;
  let child: ChildProcess | undefined;

  /** Same state as a client lost mid-insert: open transaction, lock held. */
  async function leaveOrphanTransaction() {
    await orphan.query("BEGIN");
    await orphan.query("INSERT INTO messages (id) VALUES ('orphan')");
  }

  beforeEach(async () => {
    pool = await createPool({ backend: "postgres", connectionString: url! }, 5);
    await pool.query("DROP TABLE IF EXISTS chunks, sessions_meta, messages, tool_calls, csm_schema_versions");
    orphan = new Client({ connectionString: url });
    orphan.on("error", () => { /* terminated by the server in some tests */ });
    await orphan.connect();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "csm-pg-"));
  });

  afterEach(async () => {
    child?.kill();
    child = undefined;
    await orphan.end();
    await pool.end();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("starts despite an open write transaction once the schema is applied", async () => {
    await ensureSchema(pool, DDL);
    await leaveOrphanTransaction();
    // The DDL itself would block here: only skipping it lets this resolve.
    await ensureSchema(pool, DDL, 500);
  });

  it("reports the blocking transaction when schema changes cannot get their lock", async () => {
    await ensureSchema(pool, DDL);
    await leaveOrphanTransaction();
    const { rows } = await orphan.query("SELECT pg_backend_pid() AS pid");
    await expect(ensureSchema(pool, DDL + "\n-- next version", 300))
      .rejects.toThrow(new RegExp(`waiting 0\\.3s for a lock.*pid ${rows[0].pid} `));
  });

  it("re-applies the schema when a table is missing, and survives concurrent starts", async () => {
    await Promise.all([1, 2, 3, 4].map(() => ensureSchema(pool, DDL)));
    await pool.query("DROP TABLE messages");
    await ensureSchema(pool, DDL);
    await pool.query("SELECT * FROM messages");
  });

  it("has the server release locks when a client goes silent mid-transaction", async () => {
    await ensureSchema(pool, DDL);
    await expect(withTransaction(pool, async (tx) => {
      await tx.query("INSERT INTO messages (id) VALUES ('lost')");
      await new Promise((r) => setTimeout(r, 1000));
      await tx.query("SELECT 1");
    }, 200)).rejects.toThrow();
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM messages");
    expect(rows[0].n).toBe(0);
  });

  /** Marks the real schema as applied, then leaves a writer stuck on it. */
  async function realSchemaWithOrphan() {
    await ensureSchema(pool, DDL);
    const fingerprint = createHash("sha256").update(getSchemaSQL(3072) + getMigrationsSQL()).digest("hex");
    await pool.query("INSERT INTO csm_schema_versions (fingerprint) VALUES ($1)", [fingerprint]);
    await leaveOrphanTransaction();
  }

  function start(args: string[]): ChildProcess {
    child = spawn(path.join(root, "node_modules/.bin/tsx"), args, {
      cwd: root,
      env: { ...process.env, HOME: home, CSM_BACKEND: "postgres", CSM_POSTGRES_URL: url, OPENAI_API_KEY: "test" },
    });
    return child;
  }

  function waitForOutput(stream: NodeJS.ReadableStream, text: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`no "${text}" in: ${out}`)), 15_000);
      stream.on("data", (d) => {
        out += d;
        if (out.includes(text)) { clearTimeout(timer); resolve(out); }
      });
    });
  }

  it("`web` starts listening while a write transaction is stuck", async () => {
    await realSchemaWithOrphan();
    const proc = start(["src/cli.ts", "web", "--port", "33991"]);
    await waitForOutput(proc.stdout!, "http://localhost:33991");
  });

  it("the MCP server answers initialize while a write transaction is stuck", async () => {
    await realSchemaWithOrphan();
    const proc = start(["mcp/index.ts"]);
    proc.stdin!.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }) + "\n");
    await waitForOutput(proc.stdout!, '"serverInfo"');
  });
});
