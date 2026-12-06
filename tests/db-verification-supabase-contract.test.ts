import { describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { databaseOptions } from "../apps/web/src/server/database-options";
import { testDirectory } from "../scripts/test-directory";
import { MANUAL, MIGRATIONS, ROOT, SCRIPT, UNGRANTED_BY_REPO_SCRIPTS, buildAt018 } from "./db-verification-harness";

// What the repository itself promises about Supabase, checked statically and on PGlite. Whatever needs a real
// Supabase project (pooler, platform defaults, SQL Editor, lock behaviour, PostGIS) is listed in
// docs/ops/db-020-021-recovery.md section 8 with the commands to check it on an isolated database.

const options = (url: string, schema = "ibvs") =>
  databaseOptions({ DATABASE_URL: url, DATABASE_SCHEMA: schema, DATABASE_POOL_MAX: 5 } as never);

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("connection options (database-options.ts)", () => {
  it("sets the schema through the connection's search_path, with extensions before public", () => {
    expect(options("postgresql://u:p@aws-0-x.pooler.supabase.com:5432/postgres").options).toBe("-c search_path=ibvs,extensions,public");
    expect(options("postgresql://u:p@aws-0-x.pooler.supabase.com:5432/postgres", "public").options).toBe("-c search_path=public,extensions,public");
  });

  it("verifies the server certificate on Supabase hosts and refuses a weaker sslmode or ssl flag", () => {
    for (const host of ["db.abcdefgh.supabase.co", "aws-0-ap-northeast-1.pooler.supabase.com"]) {
      expect(options(`postgresql://u:p@${host}:5432/postgres`).ssl).toEqual({ rejectUnauthorized: true });
      expect(options(`postgresql://u:p@${host}:5432/postgres?sslmode=verify-full`).ssl).toEqual({ rejectUnauthorized: true });
      expect(() => options(`postgresql://u:p@${host}:5432/postgres?sslmode=require`)).toThrow(/verify-full/);
      expect(() => options(`postgresql://u:p@${host}:5432/postgres?ssl=false`)).toThrow(/TLS/);
    }
    // A non-Supabase host (CI, local compose) is left alone.
    expect(options("postgresql://u:p@localhost:5432/db").ssl).toBeUndefined();
  });

  it("is the same for the session pooler (5432) and the transaction pooler (6543): the port selects the mode, the code does not branch on it", () => {
    const session = options("postgresql://u:p@aws-0-x.pooler.supabase.com:5432/postgres");
    const transaction = options("postgresql://u:p@aws-0-x.pooler.supabase.com:6543/postgres");
    expect({ ...transaction, connectionString: "" }).toEqual({ ...session, connectionString: "" });
    expect(session).toMatchObject({ max: 5, application_name: "ibvs-web", connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 });
  });
});

describe("application SQL is safe behind a transaction-mode pooler (source scan)", () => {
  it("uses no session-level state: no session advisory locks, LISTEN/NOTIFY, temp tables, session SET, or named prepared statements", async () => {
    const files = [...(await sourceFiles(path.join(ROOT, "apps", "web", "src"))), ...(await sourceFiles(path.join(ROOT, "scripts")))].filter((f) => !f.endsWith("check-postgis.ts"));
    const offenders: string[] = [];
    const rules: [string, RegExp][] = [
      ["session advisory lock", /pg_(try_)?advisory_lock\s*\(/],
      ["listen/notify", /\b(LISTEN|NOTIFY|pg_notify)\b\s/],
      ["temp table", /CREATE\s+TEMP(ORARY)?\s/i],
      ["session SET", /["'`]\s*SET\s+(?!LOCAL\b)(SESSION\s+)?[a-z_.]+\s*(=|TO)\b/],
      ["named prepared statement", /\bname:\s*["'][^"']+["']\s*,\s*text:/],
      ["PREPARE/DEALLOCATE", /["'`]\s*(PREPARE|DEALLOCATE)\s/i],
    ];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      for (const [label, pattern] of rules) if (pattern.test(text)) offenders.push(`${path.relative(ROOT, file)}: ${label}`);
    }
    expect(offenders).toEqual([]);
  });

  it("only transaction-scoped locking and SET LOCAL appear", async () => {
    const all = (await Promise.all((await sourceFiles(path.join(ROOT, "apps", "web", "src"))).map((f) => readFile(f, "utf8")))).join("\n");
    expect(all).toContain("pg_advisory_xact_lock");
    expect(all).toMatch(/SET LOCAL lock_timeout/);
  });
});

describe("the SQL files", () => {
  it("enable no row-level security and create no policies, in migrations, manual scripts or db/supabase.sql", async () => {
    const files = [
      ...(await readdir(MIGRATIONS)).map((f) => path.join(MIGRATIONS, f)),
      ...(await readdir(MANUAL)).map((f) => path.join(MANUAL, f)),
      path.join(ROOT, "db", "supabase.sql"),
    ];
    for (const file of files) expect(await readFile(file, "utf8"), file).not.toMatch(/ROW\s+LEVEL\s+SECURITY|CREATE\s+POLICY/i);
  });

  it("the hosted script qualifies every object with ibvs, sets only transaction-local settings, and names no extension", async () => {
    const text = await readFile(SCRIPT, "utf8");
    const statements = text.split("\n").filter((l) => /^(CREATE (TABLE|INDEX|TRIGGER)|INSERT INTO|GRANT)/.test(l.trim()));
    expect(statements.length).toBeGreaterThan(6);
    for (const line of statements.filter((l) => !/^GRANT/.test(l))) expect(line).toMatch(/ibvs\./);
    expect(text).toMatch(/^SET LOCAL search_path TO ibvs, public;$/m);
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';$/m);
    expect(text).toMatch(/^SET LOCAL statement_timeout = '2min';$/m);
    expect(text).not.toMatch(/^SET (?!LOCAL)/m);
    expect(text).not.toMatch(/CREATE EXTENSION/i);
    expect(text.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(text.match(/^BEGIN;$/gm)).toHaveLength(1);
  });

  it("F12: db/schema.sql and db/schema-fresh.sql still stop at migration 006, so a project built from either is not at 018 and the candidate would report 503", async () => {
    for (const file of ["schema.sql", "schema-fresh.sql"]) {
      const text = await readFile(path.join(ROOT, "db", file), "utf8");
      const names = [...new Set([...text.matchAll(/'(\d{3}_[a-z0-9_]+\.sql)'/g)].map((m) => m[1]))].sort();
      expect(names, file).toEqual((await readdir(MIGRATIONS)).filter((f) => f <= "006_location_management.sql").sort());
    }
  });
});

describe("F11: privileges of ibvs_app on objects created by migrations 007-009", () => {
  it("the repository's own scripts (supabase.sql, then manual 007-018) leave exactly these objects without any ibvs_app privilege", async () => {
    const dir = await testDirectory("dbv-grants-");
    await buildAt018(dir, false, false);
    const pg = new PGlite(dir);
    try {
      const rows = await pg.query<{ t: string }>(
        `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'ibvs' AND c.relkind IN ('r','v')
            AND NOT has_table_privilege('ibvs_app', c.oid, 'SELECT') ORDER BY 1`,
      );
      expect(rows.rows.map((r) => r.t)).toEqual(UNGRANTED_BY_REPO_SCRIPTS);
      // The new 020 tables are not among them: the hosted script grants them itself.
      expect(rows.rows.map((r) => r.t)).not.toContain("mfa_step_ups");
    } finally {
      await pg.close();
    }
  }, 300_000);
});
