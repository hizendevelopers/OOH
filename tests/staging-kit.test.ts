// Pure parts of the guided staging setup: URL building and encoding, masking and redaction, SCRAM verifier,
// the Vercel plan (against recorded sample API JSON), connection settings, and refusal logic.
// No test here contacts a hosted service: fetch is replaced by a stub that records calls.
import { PGlite } from "@electric-sql/pglite";
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROOT } from "./staging-fixture";
import { clientConfig, safeMessage } from "../scripts/staging-connect";
import { scramVerifier, generateSecret } from "../scripts/staging-lib";
import {
  VercelClient,
  buildStagingUrl,
  describeTarget,
  maskHost,
  normaliseEnvs,
  planVercelEnv,
  redact,
  sharedSettingsToCreate,
  stagingUserFor,
  validatePreviewOrigin,
  verifyNarrowed,
  type Action,
  type Desired,
} from "../scripts/staging-vercel";

// Shape of GET /v10/projects/{id}/env (names, ids and targets; sensitive values are never returned).
const SAMPLE = {
  envs: [
    { id: "e1", key: "DATABASE_URL", type: "sensitive", target: ["production", "preview"] },
    { id: "e2", key: "DATABASE_SCHEMA", type: "plain", target: ["production", "preview", "development"] },
    { id: "e3", key: "BETTER_AUTH_SECRET", type: "sensitive", target: ["production"] },
    { id: "e4", key: "BETTER_AUTH_URL", type: "plain", target: ["production"] },
    { id: "e5", key: "IBVS_REQUIRE_SIGN_IN", type: "plain", target: ["production", "preview"] },
    { id: "e6", key: "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", type: "plain", target: ["production"] },
    { id: "e7", key: "IBVS_EVIDENCE_S3_BUCKET", type: "plain", target: ["production", "preview"] },
    { id: "e8", key: "IBVS_ALLOW_LOCAL_DB", type: "plain", target: "preview" },
    { id: "e9", key: "DATABASE_POOL_MAX", type: "plain", target: ["preview"] },
    { id: "e10", key: "UNRELATED", type: "plain", target: ["production", "preview"] },
  ],
};
const desired: Desired[] = [
  { key: "DATABASE_URL", value: "v1", type: "sensitive" },
  { key: "DATABASE_SCHEMA", value: "ibvs_staging", type: "plain" },
  { key: "BETTER_AUTH_SECRET", value: "v3", type: "sensitive" },
  { key: "BETTER_AUTH_URL", value: "https://x.example", type: "plain" },
  { key: "DATABASE_POOL_MAX", value: "2", type: "plain" },
];

describe("connection strings", () => {
  const admin = "postgresql://postgres.abcdefghijklmnop:AdminPass@aws-0-eu-west-1.pooler.supabase.com:5432/postgres";
  it("carries the project ref into the pooler user, encodes the password, and never reuses the admin credentials", () => {
    expect(stagingUserFor("postgres.abcdefghijklmnop")).toBe("ibvs_staging_app.abcdefghijklmnop");
    expect(stagingUserFor("postgres")).toBe("ibvs_staging_app");
    const nasty = "p@ss/w:rd#?%&+ =";
    const url = buildStagingUrl(admin, nasty);
    expect(url).not.toContain("AdminPass");
    expect(url).not.toContain(nasty);
    const parsed = new URL(url);
    expect(decodeURIComponent(parsed.username)).toBe("ibvs_staging_app.abcdefghijklmnop");
    expect(decodeURIComponent(parsed.password)).toBe(nasty);
    expect(parsed.hostname).toBe("aws-0-eu-west-1.pooler.supabase.com");
    expect(parsed.port).toBe("5432");
    expect(parsed.pathname).toBe("/postgres");
    expect(parsed.search).toBe("");
    expect(new URL(buildStagingUrl(admin, "x", "6543")).port).toBe("6543");
    // The session pooler is the default even when the admin string used transaction mode.
    expect(new URL(buildStagingUrl(admin.replace(":5432", ":6543"), "x")).port).toBe("5432");
    expect(new URL(buildStagingUrl("postgresql://postgres:pw@db.projectref.supabase.co:5432/postgres", "x")).port).toBe("5432");
  });
  it("accepts the generated password and the URL shape the application validates", () => {
    const password = generateSecret(32);
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(buildStagingUrl("postgresql://postgres:pw@db.projectref.supabase.co:5432/postgres", password)).toMatch(/^postgresql:\/\/ibvs_staging_app:/);
  });
  it("drops a non-verify-full sslmode on Supabase and keeps certificate validation", () => {
    const config = clientConfig("postgresql://u:p@db.ref.supabase.co:5432/postgres?sslmode=require", "x");
    expect(config.ssl).toEqual({ rejectUnauthorized: true });
    expect(config.connectionString).not.toContain("sslmode");
    expect(clientConfig("postgresql://u:p@localhost:5432/db", "x").ssl).toBeUndefined();
  });
});

describe("masking and redaction", () => {
  it("shows only a host suffix and the database name", () => {
    expect(maskHost("aws-0-eu-west-1.pooler.supabase.com")).toBe("****.pooler.supabase.com");
    expect(maskHost("db.abcdefghijklmnop.supabase.co")).toBe("****.supabase.co");
    expect(maskHost("localhost")).toBe("****");
    const t = describeTarget("postgresql://postgres.ref:secret@aws-0-eu-west-1.pooler.supabase.com:6543/postgres");
    expect(JSON.stringify(t)).not.toMatch(/secret|ref/);
    expect(t).toEqual({ host: "****.pooler.supabase.com", database: "postgres", port: "6543" });
  });
  it("redacts tokens, passwords (plain and URL-encoded) and connection strings", () => {
    const text = "fail with Bearer abc123SECRET and p%40ss-word! at postgresql://u:p%40ss-word!@h:5432/db token=tok_123456789";
    const out = redact(text, ["tok_123456789", "p@ss-word!"]);
    expect(out).not.toMatch(/abc123SECRET|p%40ss-word|tok_123456789|postgresql:\/\/u:/);
    expect(safeMessage(new Error("could not connect to postgres://admin:hunter2@host/db"), ["hunter2"])).toBe("could not connect to postgresql://****");
  });
});

describe("SCRAM verifier", () => {
  it("is a valid SCRAM-SHA-256 verifier derived from the password, and PostgreSQL accepts it", async () => {
    const salt = Buffer.from("0123456789abcdef");
    const v = scramVerifier("correct horse", salt);
    const [, params, keys] = v.match(/^SCRAM-SHA-256\$(\d+:[^$]+)\$(.+)$/)!.slice(0, 3).length === 3 ? v.split("$") : [];
    expect(params).toBe(`4096:${salt.toString("base64")}`);
    const salted = pbkdf2Sync("correct horse", salt, 4096, 32, "sha256");
    const stored = createHash("sha256").update(createHmac("sha256", salted).update("Client Key").digest()).digest("base64");
    const server = createHmac("sha256", salted).update("Server Key").digest("base64");
    expect(keys).toBe(`${stored}:${server}`);
    expect(v).not.toContain("correct horse");
    expect(scramVerifier("correct horse")).not.toBe(v); // random salt
    const pg = new PGlite();
    await pg.exec("CREATE ROLE r LOGIN");
    await pg.exec(`ALTER ROLE r PASSWORD '${v}'`);
    expect((await pg.query("SELECT rolpassword FROM pg_authid WHERE rolname='r'")).rows[0]).toEqual({ rolpassword: v });
    await pg.close();
  });
});

describe("Vercel plan", () => {
  const existing = normaliseEnvs(SAMPLE);
  it("normalises targets given as a string and ignores values", () => {
    expect(existing.find((e) => e.id === "e8")!.target).toEqual(["preview"]);
    expect(JSON.stringify(existing)).not.toContain("value");
  });
  it("by default only reports overlaps and the exact edit, and changes nothing", () => {
    const plan = planVercelEnv(existing, desired, { allowNarrow: false });
    expect(plan.actions.some((a) => a.op === "narrow")).toBe(false);
    expect(plan.blockers.join("\n")).toMatch(/DATABASE_URL.*production\+preview/);
    expect(plan.blockers.join("\n")).toMatch(/IBVS_EVIDENCE_S3_BUCKET/);
    expect(plan.manualEdits.join("\n")).toContain('Edit "DATABASE_URL"');
    expect(plan.manualEdits.join("\n")).toContain("untick Preview");
  });
  it("with the flag, narrows overlapping entries first, only removing the Preview target", () => {
    const plan = planVercelEnv(existing, desired, { allowNarrow: true });
    expect(plan.blockers).toEqual([expect.stringContaining("IBVS_ALLOW_LOCAL_DB: entry is Preview-only")]);
    const ops = plan.actions.map((a) => a.op);
    const lastNarrow = ops.lastIndexOf("narrow");
    expect(ops.indexOf("create")).toBeGreaterThan(lastNarrow);
    expect(plan.actions.filter((a): a is Extract<Action, { op: "narrow" }> => a.op === "narrow").map((a) => [a.key, a.to])).toEqual(
      expect.arrayContaining([
        ["DATABASE_URL", ["production"]],
        ["DATABASE_SCHEMA", ["production", "development"]],
        ["IBVS_EVIDENCE_S3_BUCKET", ["production"]],
      ]),
    );
  });
  it("never touches entries without a Preview target, never deletes, and keeps the Production target", () => {
    const plan = planVercelEnv(existing, desired, { allowNarrow: true });
    const touched = plan.actions.map((a) => ("id" in a ? a.id : ""));
    expect(touched).not.toContain("e3");
    expect(touched).not.toContain("e4");
    expect(touched).not.toContain("e6");
    expect(touched).not.toContain("e10"); // unrelated shared entry stays shared
    expect(plan.actions.every((a) => ["narrow", "update", "create", "skip"].includes(a.op))).toBe(true);
    for (const a of plan.actions) if (a.op === "narrow") expect(a.to).toContain("production");
    // BETTER_AUTH_SECRET / URL exist for Production only, so Preview-only entries are simply created.
    expect(plan.actions.filter((a) => a.op === "create").map((a) => a.key)).toEqual(expect.arrayContaining(["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"]));
    // An existing Preview-only entry is updated, not duplicated.
    expect(plan.actions.find((a) => a.op === "update")).toMatchObject({ id: "e9", key: "DATABASE_POOL_MAX" });
  });
  it("narrows IBVS_ALLOW_LOCAL_DB only when it is shared, and blocks Preview-only or branch-specific ones", () => {
    const plan = planVercelEnv(existing, desired, { allowNarrow: true });
    expect(plan.blockers.join("\n")).toMatch(/IBVS_ALLOW_LOCAL_DB: entry is Preview-only/);
    const branch = planVercelEnv([{ id: "b1", key: "DATABASE_URL", target: ["preview"], gitBranch: "main" }], desired, { allowNarrow: true });
    expect(branch.blockers.join("\n")).toMatch(/branch-specific/);
    const shared = planVercelEnv([{ id: "l1", key: "IBVS_ALLOW_LOCAL_DB", target: ["production", "preview"] }], [], { allowNarrow: true });
    expect(shared.actions).toEqual([expect.objectContaining({ op: "narrow", key: "IBVS_ALLOW_LOCAL_DB", to: ["production"] })]);
  });
  it("refuses to narrow an entry that would lose its only Production target", () => {
    const plan = planVercelEnv([{ id: "x", key: "DATABASE_URL", target: ["preview", "development"] }], desired, { allowNarrow: true });
    expect(plan.blockers.join("\n")).toMatch(/no Production target/);
  });
  it("confirms a narrowing only from a re-read that still has the entry, Production, and no Preview", () => {
    const action = { op: "narrow" as const, id: "e1", key: "DATABASE_URL", from: ["production", "preview"], to: ["production"], reason: "" };
    expect(verifyNarrowed(normaliseEnvs({ envs: [{ id: "e1", key: "DATABASE_URL", target: ["production"] }] }), action)).toBe(true);
    expect(verifyNarrowed(normaliseEnvs({ envs: [{ id: "e1", key: "DATABASE_URL", target: ["production", "preview"] }] }), action)).toBe(false);
    expect(verifyNarrowed(normaliseEnvs({ envs: [] }), action)).toBe(false);
    expect(verifyNarrowed(normaliseEnvs({ envs: [{ id: "e1", key: "DATABASE_URL", target: ["preview"] }] }), action)).toBe(false);
  });
  it("reports GPS and sign-in settings by name only, and supplies only those Preview does not inherit", () => {
    const plan = planVercelEnv(existing, [], { allowNarrow: false });
    expect(plan.notes.join("\n")).toMatch(/NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: set for production but NOT Preview/);
    expect(plan.notes.join("\n")).toMatch(/IBVS_REQUIRE_SIGN_IN: inherited by Preview/);
    const create = sharedSettingsToCreate(existing, { NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: "100" });
    expect(create).toEqual([{ key: "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", value: "100", type: "plain" }]);
    expect(sharedSettingsToCreate([], {}).find((d) => d.key === "IBVS_REQUIRE_SIGN_IN")).toMatchObject({ value: "true" });
  });
  it("accepts only a stable https origin", () => {
    expect(validatePreviewOrigin("https://ibvs-staging.example.com")).toBe("https://ibvs-staging.example.com");
    expect(validatePreviewOrigin("https://ibvs-git-staging-team.vercel.app")).toContain("git-staging");
    expect(() => validatePreviewOrigin("http://x.example")).toThrow();
    expect(() => validatePreviewOrigin("https://x.example/")).toThrow();
    expect(() => validatePreviewOrigin("https://ibvs-abc123def-team.vercel.app")).toThrow(/per-deployment/);
  });
});

describe("Vercel client (stubbed fetch)", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("creates Preview-only entries, sends the token as a bearer header, and redacts it from errors", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ error: { code: "forbidden", message: "bad token tok_SECRET_123456" } }), { status: 403 });
    });
    const client = new VercelClient("tok_SECRET_123456", "prj_1", "team_1");
    await expect(client.create("DATABASE_URL", "v", "sensitive")).rejects.toThrow(/HTTP 403 forbidden bad token \*\*\*\*/);
    expect(calls[0].url).toBe("https://api.vercel.com/v10/projects/prj_1/env?teamId=team_1");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ key: "DATABASE_URL", value: "v", type: "sensitive", target: ["preview"] });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer tok_SECRET_123456");
    await expect(client.setTargets("e1", ["production"])).rejects.toThrow();
    expect(calls[1].url).toBe("https://api.vercel.com/v9/projects/prj_1/env/e1?teamId=team_1");
    expect(calls[1].init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ target: ["production"] });
  });
  it("lists names and targets", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(SAMPLE), { status: 200 }));
    expect((await new VercelClient("t", "p").list()).length).toBe(10);
  });
});

describe("guided setup script", () => {
  it("is PowerShell 5.1 compatible, hides secrets and never writes them to disk or the console", async () => {
    const ps1 = await readFile(`${ROOT}/scripts/staging-setup.ps1`, "utf8");
    expect(ps1).not.toMatch(/&&|\|\|/);
    expect(ps1).toContain("-AsSecureString");
    expect(ps1).toContain("[switch]$WhatIf");
    expect(ps1).toContain("[switch]$SkipVercel");
    expect(ps1).toContain("[switch]$AllowEditProductionScopedEntries");
    expect(ps1).not.toMatch(/Write-Host.*(\$env:|\$admin|\$token)|Out-File|Set-Content|Add-Content/);
    expect(ps1).toMatch(/Remove-Item "Env:\$name"/);
  });
  it("the runner has no destructive probe, no psql, and no .env access", async () => {
    for (const f of ["staging-run.ts", "staging-migrate.ts", "staging-verify-isolation.ts", "seed-staging.ts"]) {
      const text = await readFile(`${ROOT}/scripts/${f}`, "utf8");
      expect(text, f).not.toMatch(/destructiveProbes|spawn\("psql|\.env\.local|dotenv|loadEnvConfig|with-app-env/);
    }
  });
});
