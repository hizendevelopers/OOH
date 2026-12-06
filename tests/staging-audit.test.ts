/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows */
// Regression tests for the independent audit of the staging kit. Nothing here contacts a hosted service: Vercel is an
// in-memory fake or a stubbed fetch, the database is PGlite, and PowerShell is only run with -WhatIf or with invalid input.
import { PGlite } from "@electric-sql/pglite";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, buildProductionLike, buildProductionRealOrder, conn, runProvision } from "./staging-fixture";
import {
  STAGING_ROLE,
  adminSideChecks,
  assertNoProductionReference,
  buildPlan,
  fingerprintProduction,
  renderReport,
  rewriteForStaging,
  roleSideChecks,
  stagingMigrate,
} from "../scripts/staging-lib";
import { confirmationMatches, confirmationPhrase, projectRefFromUrl, runSetup, transportWarnings, type SetupFlags } from "../scripts/staging-setup-core";
import { ask } from "../scripts/staging-prompt";
import { PassThrough, Writable } from "node:stream";
import { StateCorruptError, childEnv, loadState, saveState } from "../scripts/staging-state";
import { clientConfig } from "../scripts/staging-connect";
import {
  SHARED_SETTINGS,
  VercelClient,
  normaliseEnvs,
  parsePreviewSettings,
  sharedSettingsPlan,
  type VercelEnv,
  type VercelLike,
} from "../scripts/staging-vercel";

const ADMIN_URL = "postgresql://postgres.abcdefghijklmnop:AdminPass@aws-0-eu-west-1.pooler.supabase.com:5432/postgres";
const asRole = (pg: PGlite) => pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
const unRole = (pg: PGlite) => pg.exec("RESET ROLE; RESET search_path");

describe("items 3 and 4: PUBLIC EXECUTE and the creator's ADMIN OPTION membership", () => {
  it("provisioning succeeds on production built in the real manual order, and production is unchanged", async () => {
    const pg = new PGlite();
    await buildProductionRealOrder(pg);
    const c = conn(pg);
    const publicExecute = (await pg.query("SELECT count(*)::int n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='ibvs' AND has_function_privilege('public', p.oid, 'EXECUTE')")).rows[0] as { n: number };
    expect(publicExecute.n, "the fixture must reproduce the default PUBLIC EXECUTE").toBeGreaterThan(0);
    const before = await fingerprintProduction(c);
    await runProvision(pg);
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    await stagingMigrate(c, await buildPlan(ROOT));
    expect((await fingerprintProduction(c)).hash).toBe(before.hash);
    await asRole(pg);
    const checks = await roleSideChecks(c, { emulated: true });
    await unRole(pg);
    expect(checks.results.filter((r) => r.status === "fail"), renderReport(checks)).toEqual([]);
    const info = checks.results.find((r) => r.name.startsWith("ibvs functions executable through the default PUBLIC EXECUTE"));
    expect(info?.status).toBe("info");
    expect(info?.detail).toMatch(/unreachable without USAGE/);
    await pg.close();
  }, 120000);

  it("still FAILS when the role does have USAGE on ibvs and can execute its functions", async () => {
    const pg = new PGlite();
    await buildProductionRealOrder(pg);
    await runProvision(pg);
    await stagingMigrate(conn(pg), await buildPlan(ROOT));
    await pg.exec(`GRANT USAGE ON SCHEMA ibvs TO ${STAGING_ROLE}`);
    await asRole(pg);
    const checks = await roleSideChecks(conn(pg), { emulated: true });
    await unRole(pg);
    expect(checks.results.find((r) => r.name === "no EXECUTE on any ibvs function")?.status).toBe("fail");
    await pg.close();
  }, 120000);

  it("ignores the creating admin's ADMIN OPTION row (INHERIT/SET false), but any other membership still fails", async () => {
    const pg = new PGlite();
    await buildProductionLike(pg);
    await runProvision(pg);
    await pg.exec(`GRANT ${STAGING_ROLE} TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`);
    const c = conn(pg);
    await runProvision(pg); // re-run is accepted
    const admin = await adminSideChecks(c);
    expect(admin.results.find((r) => r.name.startsWith("no role is a member of it"))?.status).toBe("pass");
    // An ordinary membership of another role is refused by the provisioner and by the inspection.
    await pg.exec(`GRANT ${STAGING_ROLE} TO anon`);
    await expect(runProvision(pg)).rejects.toThrow(/member of ibvs_staging_app/);
    expect((await adminSideChecks(c)).results.find((r) => r.name.startsWith("no role is a member of it"))?.status).toBe("fail");
    await pg.exec(`REVOKE ${STAGING_ROLE} FROM anon`);
    // The creator holding INHERIT or SET is NOT the tolerated shape.
    await pg.exec(`REVOKE ${STAGING_ROLE} FROM postgres; GRANT ${STAGING_ROLE} TO postgres WITH ADMIN OPTION, INHERIT TRUE, SET FALSE`);
    await expect(runProvision(pg)).rejects.toThrow(/member of ibvs_staging_app/);
    await pg.close();
  }, 120000);
});

describe("item 12: the whole-database sweep", () => {
  it("fails on a PUBLIC-readable view over a production table and on a SECURITY DEFINER function reading ibvs; warns on a harmless one", async () => {
    const pg = new PGlite();
    await buildProductionLike(pg);
    await runProvision(pg);
    const c = conn(pg);
    await stagingMigrate(c, await buildPlan(ROOT));
    const clean = async (allowRelations?: string[]) => {
      await asRole(pg);
      const r = await roleSideChecks(c, { emulated: true, allowRelations });
      await unRole(pg);
      return r;
    };
    expect((await clean()).results.filter((r) => r.status === "fail")).toEqual([]);
    // Negative control 1: a view in public over a production table, readable by PUBLIC.
    await pg.exec("CREATE VIEW public.leak AS SELECT id, name FROM ibvs.organizations; GRANT SELECT ON public.leak TO PUBLIC");
    // ... and a second view built on the first (indirect).
    await pg.exec("CREATE VIEW public.leak2 AS SELECT * FROM public.leak; GRANT SELECT ON public.leak2 TO PUBLIC");
    const withView = await clean();
    const viewCheck = withView.results.find((r) => r.name.startsWith("no view outside ibvs/ibvs_staging"))!;
    expect(viewCheck.status).toBe("fail");
    expect(viewCheck.detail).toContain("public.leak");
    expect(viewCheck.detail).toContain("public.leak2");
    expect((await adminSideChecks(c)).results.find((r) => r.name.startsWith("no view outside ibvs/ibvs_staging"))?.status).toBe("fail");
    await pg.exec("DROP VIEW public.leak2; DROP VIEW public.leak");
    // Negative control 2: SECURITY DEFINER function in public reading ibvs.
    await pg.exec("CREATE FUNCTION public.leak_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*)::int FROM ibvs.organizations $$");
    const withFn = await clean();
    expect(withFn.results.find((r) => r.name.startsWith("no executable SECURITY DEFINER function"))?.status).toBe("fail");
    await pg.exec("DROP FUNCTION public.leak_fn()");
    // A SECURITY DEFINER function whose owner can reach ibvs FAILS even when its text never names ibvs.
    await pg.exec("CREATE FUNCTION public.harmless() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$");
    const reaching = await clean();
    expect(reaching.results.find((r) => r.name.startsWith("no executable SECURITY DEFINER function"))?.status).toBe("fail");
    expect(reaching.results.find((r) => r.name.startsWith("no executable SECURITY DEFINER function"))?.detail).toContain("owner_reaches_ibvs=true");
    // ... and it is allow-listed only by full identity through the explicit switch (a bare name never is).
    expect((await clean(["public.harmless"])).results.find((r) => r.name.startsWith("no executable SECURITY DEFINER function"))?.status).toBe("fail");
    expect((await clean(["public.harmless()"])).results.filter((r) => r.status === "fail")).toEqual([]);
    await pg.exec("DROP FUNCTION public.harmless()");
    // A definer owned by a role that cannot reach ibvs and never mentions it is only a warning.
    await pg.exec("CREATE ROLE plain_owner NOLOGIN; GRANT CREATE ON SCHEMA public TO plain_owner; SET ROLE plain_owner");
    await pg.exec("CREATE FUNCTION public.benign() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$");
    await pg.exec("RESET ROLE");
    const benign = await clean();
    expect(benign.results.filter((r) => r.status === "fail")).toEqual([]);
    expect(benign.results.find((r) => r.name.startsWith("other executable SECURITY DEFINER"))?.status).toBe("warn");
    await pg.exec("DROP FUNCTION public.benign()");
    // Any readable table outside ibvs_staging FAILS, even one unrelated to ibvs, unless the owner allow-lists it.
    await pg.exec("CREATE TABLE public.unrelated(x int); GRANT SELECT ON public.unrelated TO PUBLIC");
    const failing = await clean();
    const rel = failing.results.find((r) => r.name.startsWith("no table, view, materialized view or foreign table"))!;
    expect(rel.status).toBe("fail");
    expect(rel.detail).toContain("public.unrelated");
    const allowed = await clean(["PUBLIC.Unrelated"]);
    expect(allowed.results.filter((r) => r.status === "fail")).toEqual([]);
    expect(allowed.results.find((r) => r.name === "allow-listed readable relations")?.detail).toContain("public.unrelated");
    expect((await adminSideChecks(c, { allowRelations: ["public.unrelated"] })).results.filter((r) => r.status === "fail")).toEqual([]);
    expect((await adminSideChecks(c)).results.find((r) => r.name.startsWith("no table, view, materialized view or foreign table"))?.status).toBe("fail");
    // A same-named ORDINARY table is not trusted by the default allow-list (it must be owned by the postgis extension).
    await pg.exec("DROP TABLE public.unrelated; CREATE TABLE public.spatial_ref_sys(srid int); GRANT SELECT ON public.spatial_ref_sys TO PUBLIC");
    const fake = (await clean()).results.find((r) => r.name.startsWith("no table, view, materialized view or foreign table"))!;
    expect(fake.status).toBe("fail");
    expect(fake.detail).toContain("public.spatial_ref_sys");
    // The owner can still approve it by name, explicitly.
    expect((await clean(["public.spatial_ref_sys"])).results.filter((r) => r.status === "fail")).toEqual([]);
    await pg.close();
  }, 120000);
});

describe("item 13: case-insensitive rewrite and guard", () => {
  it("rewrites every case variant, including dollar-quoted text, and leaves identifiers like IBVS-006 alone", () => {
    const sql = `GRANT SELECT ON IBVS.organizations TO Ibvs_App; SELECT 'ibvs.x'; DO $b$ BEGIN PERFORM 1 FROM IBVS.t; END $b$; -- IBVS-006 note`;
    const out = rewriteForStaging(sql);
    expect(out).toContain("ibvs_staging.organizations TO ibvs_staging_app");
    expect(out).toContain("DO $b$ BEGIN PERFORM 1 FROM ibvs_staging.t");
    expect(out).toContain("IBVS-006");
    expect(() => assertNoProductionReference("x", out)).not.toThrow();
    expect(rewriteForStaging(`SELECT 1 FROM "ibvs".t`)).toContain('"ibvs_staging".t');
  });
  it("rewrites names right after a dollar-quote tag and before a comment (ibvs--)", () => {
    const out = rewriteForStaging("DO $b$ BEGIN PERFORM 1 FROM ibvs.t; END $b$; SELECT 1 FROM ibvs--note\n; SELECT $$ibvs.x$$; SELECT $tag$IBVS_APP$tag$");
    expect(out).toContain("$b$ BEGIN PERFORM 1 FROM ibvs_staging.t");
    expect(out).toContain("FROM ibvs_staging--note");
    expect(out).toContain("$$ibvs_staging.x$$");
    expect(out).toContain("$tag$ibvs_staging_app$tag$");
    expect(() => assertNoProductionReference("x", out)).not.toThrow();
    // Unrewritten, the guard sees the same forms.
    for (const bad of ["SELECT $$ibvs.x$$", "SELECT 1 FROM ibvs--c", "SELECT $t$IBVS_APP$t$"]) expect(() => assertNoProductionReference("bad", bad), bad).toThrow(/production reference/);
    expect(rewriteForStaging("-- IBVS-006 note")).toBe("-- IBVS-006 note");
  });
  it("the guard stops forms it cannot rewrite safely", () => {
    for (const bad of [`SELECT * FROM public.ibvs.t`, `SELECT * FROM "IBVS".t`, `SELECT * FROM mydb."ibvs"."t"`]) {
      expect(() => assertNoProductionReference("bad", rewriteForStaging(bad)), bad).toThrow(/production reference/);
    }
  });
});

describe("items 5, 6: PowerShell parameters (real invocations) and the documentation", () => {
  const run = (...args: string[]) =>
    spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "staging-setup.ps1"), ...args], { cwd: ROOT, encoding: "utf8", timeout: 90000, env: { ...process.env, DATABASE_URL: "", STAGING_ADMIN_DATABASE_URL: "" } });
  it.skipIf(process.platform !== "win32")("-WhatIf works with and without parameters, and bad input fails with a non-zero exit code", () => {
    const plain = run("-WhatIf");
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("-WhatIf: nothing was connected to");
    const keyed = run("-WhatIf", "-PreviewSettingKeys", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M,IBVS_REQUIRE_SIGN_IN", "-PreviewSettingValues", "100,true", "-PreviewOrigin", "https://ibvs-staging.example.com", "-SkipVercel", "-AllowDifferentGpsSettings");
    expect(keyed.status, keyed.stderr).toBe(0);
    const combined = run("-WhatIf", "-PreviewSettings", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M=100;IBVS_REQUIRE_SIGN_IN=true");
    expect(combined.status, combined.stderr).toBe(0);
    const extra = run("-WhatIf", "-AcceptSecretRotation", "-AllowReadableRelations", "public.foo,extensions.bar");
    expect(extra.status, extra.stderr).toBe(0);
    const badRelation = run("-WhatIf", "-AllowReadableRelations", "foo");
    expect(badRelation.status).not.toBe(0);
    expect(badRelation.stderr + badRelation.stdout).toMatch(/must look like schema\.name/);
    const unknown = run("-WhatIf", "-PreviewSettingKeys", "NOT_A_SETTING", "-PreviewSettingValues", "1");
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr + unknown.stdout).toMatch(/Unknown preview setting 'NOT_A_SETTING'/);
    const retired = run("-WhatIf", "-PreviewSettingKeys", "IBVS_REQUIRE_ADMIN_MFA", "-PreviewSettingValues", "true");
    expect(retired.status).not.toBe(0);
    const mismatch = run("-WhatIf", "-PreviewSettingKeys", "IBVS_REQUIRE_SIGN_IN", "-PreviewSettingValues", "true,false");
    expect(mismatch.status).not.toBe(0);
    const yes = run("-Yes");
    expect(yes.status).not.toBe(0);
    expect(yes.stderr + yes.stdout).toMatch(/only accepted together with -WhatIf/);
  }, 300000);
  it("the PowerShell script restores NODE_EXTRA_CA_CERTS and a pre-existing VERCEL_TOKEN, and sets the CA file", async () => {
    const ps1 = await readFile(path.join(ROOT, "scripts", "staging-setup.ps1"), "utf8");
    expect(ps1).toContain("db\\certs\\supabase-ca.crt");
    expect(ps1).toMatch(/NODE_EXTRA_CA_CERTS = \$caFile/);
    expect(ps1).toMatch(/SetEnvironmentVariable\(\$name, \$previous\[\$name\], 'Process'\)/);
    expect(ps1).not.toContain("[hashtable]");
    expect(existsSync(path.join(ROOT, "db", "certs", "supabase-ca.crt"))).toBe(true);
  });
  it("documentation never tells the owner to put a connection string, token or typed secret on a command line", async () => {
    // The script itself legitimately assigns the child-process variables from SecureString prompts; only docs are linted.
    for (const file of ["docs/ops/staging-isolation.md"]) {
      const text = await readFile(path.join(ROOT, file), "utf8");
      expect(text, file).not.toMatch(/postgres(ql)?:\/\/[^\s:@<>]+:[^\s@<>]+@/); // a URL carrying a password
      expect(text, file).not.toMatch(/\$env:\w*URL\s*=/);
      expect(text, file).not.toMatch(/\$env:VERCEL_TOKEN\s*=/);
      expect(text, file).not.toMatch(/Get-Random/);
      expect(text, file).not.toMatch(/psql\s+["']?postgres/);
    }
  });
});

describe("item 9: child processes get an allow-listed environment", () => {
  it("drops the administrative URL, the Vercel token and production settings, and keeps what Node needs", () => {
    const env = childEnv(
      { PATH: "p", SystemRoot: "r", NODE_EXTRA_CA_CERTS: "ca", STAGING_ADMIN_DATABASE_URL: "x", VERCEL_TOKEN: "t", DATABASE_URL: "d", DATABASE_MIGRATION_URL: "m", SECRET_THING: "s" },
      { STAGING_DATABASE_URL: "u", NOTHING: undefined },
    );
    expect(env).toEqual({ PATH: "p", SystemRoot: "r", NODE_EXTRA_CA_CERTS: "ca", STAGING_DATABASE_URL: "u" });
  });
});

describe("items N5, N7: typed confirmations", () => {
  it("the reset needs a distinct phrase", () => {
    expect(confirmationPhrase({ projectRefLast4: "mnop", action: "first-write" })).toBe("mnop");
    expect(confirmationPhrase({ projectRefLast4: "mnop", action: "reset" })).toBe("RESET mnop");
    expect(confirmationMatches("mnop", { projectRefLast4: "mnop", action: "reset" })).toBe(false);
    expect(confirmationMatches("RESET mnop", { projectRefLast4: "mnop", action: "reset" })).toBe(true);
    expect(confirmationMatches("RESET mnop", { projectRefLast4: "mnop" })).toBe(false);
    expect(confirmationMatches("RESET", { projectRefLast4: "", action: "reset" })).toBe(true);
  });
  it("a closed input rejects with a clear message instead of hanging, and a typed answer resolves", async () => {
    const sink = new Writable({ write: (_c, _e, cb) => cb() });
    const eof = new PassThrough();
    const pending = ask("confirm: ", eof, sink);
    eof.end();
    await expect(pending).rejects.toThrow(/Input ended before the confirmation was typed; nothing was changed/);
    const typed = new PassThrough();
    const answer = ask("confirm: ", typed, sink);
    typed.write("mnop\n");
    expect(await answer).toBe("mnop");
  });
});

describe("items 7, 22: confirmation gate and transport", () => {
  it("derives the project reference and accepts only its last four characters (or YES without one)", () => {
    expect(projectRefFromUrl(ADMIN_URL)).toBe("abcdefghijklmnop");
    expect(projectRefFromUrl("postgresql://postgres:pw@db.projectref.supabase.co:5432/postgres")).toBe("projectref");
    expect(confirmationMatches("mnop", { projectRefLast4: "mnop" })).toBe(true);
    expect(confirmationMatches("YES", { projectRefLast4: "mnop" })).toBe(false);
    expect(confirmationMatches("YES", { projectRefLast4: "" })).toBe(true);
    expect(confirmationMatches("yes", { projectRefLast4: "" })).toBe(false);
  });
  it("requires TLS for any host other than localhost and warns about the IPv6-only direct host", () => {
    expect(() => clientConfig("postgresql://u:p@db.example.com:5432/x?sslmode=disable", "t")).toThrow(/TLS is required/);
    expect(clientConfig("postgresql://u:p@db.example.com:5432/x", "t").ssl).toEqual({ rejectUnauthorized: true });
    expect(clientConfig("postgresql://u:p@localhost:5432/x?sslmode=disable", "t").ssl).toBeUndefined();
    expect(transportWarnings("postgresql://postgres:pw@db.projectref.supabase.co:5432/postgres")[0]).toMatch(/IPv6-only/);
    expect(transportWarnings(ADMIN_URL)).toEqual([]);
  });
});

describe("item 8: GPS and sign-in settings fail closed", () => {
  const e = (id: string, key: string, target: string[], type = "plain", value?: string): VercelEnv => ({ id, key, target, type, value });
  const none = { allowDifferent: false };
  it("does not propagate IBVS_REQUIRE_ADMIN_MFA (no code reads it)", () => {
    expect(SHARED_SETTINGS).not.toContain("IBVS_REQUIRE_ADMIN_MFA");
    expect(() => parsePreviewSettings(["IBVS_REQUIRE_ADMIN_MFA"], ["true"])).toThrow(/Unknown preview setting/);
  });
  it("copies a readable production-scoped value to a Preview-only entry, never loosening it", () => {
    const r = sharedSettingsPlan([e("1", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["production"], "plain", "75")], {}, none);
    expect(r.blockers).toEqual([]);
    expect(r.desired).toContainEqual({ key: "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", value: "75", type: "plain" });
  });
  it("blocks an unreadable production-scoped value that Preview would not inherit", () => {
    const r = sharedSettingsPlan([e("1", "IBVS_GPS_PROMOTION_MAX_ACCURACY_M", ["production"], "sensitive")], {}, none);
    expect(r.blockers.join("\n")).toMatch(/IBVS_GPS_PROMOTION_MAX_ACCURACY_M.*not readable/);
    const supplied = sharedSettingsPlan([e("1", "IBVS_GPS_PROMOTION_MAX_ACCURACY_M", ["production"], "sensitive")], { IBVS_GPS_PROMOTION_MAX_ACCURACY_M: "30" }, none);
    expect(supplied.blockers).toEqual([]);
    expect(supplied.desired).toContainEqual({ key: "IBVS_GPS_PROMOTION_MAX_ACCURACY_M", value: "30", type: "plain" });
  });
  it("rejects a supplied value that differs from production's readable one, unless explicitly allowed (with a warning)", () => {
    const existing = [e("1", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["production", "preview"], "plain", "75")];
    expect(sharedSettingsPlan(existing, { NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: "500" }, none).blockers.join("\n")).toMatch(/differs from production/);
    const allowed = sharedSettingsPlan(existing, { NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: "500" }, { allowDifferent: true });
    expect(allowed.blockers).toEqual([]);
    expect(allowed.warnings.join("\n")).toMatch(/Preview will NOT match production/);
    expect(sharedSettingsPlan(existing, { NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: "75" }, none).blockers).toEqual([]);
  });
  it("an existing Preview-only entry that is looser than production (or than true) is a blocker", () => {
    const stale = [e("1", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["production"], "plain", "75"), e("2", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["preview"], "plain", "500")];
    expect(sharedSettingsPlan(stale, {}, none).blockers.join("\n")).toMatch(/existing Preview-only entry \(500\) differs from production's readable value \(75\)/);
    expect(sharedSettingsPlan(stale, {}, { allowDifferent: true }).warnings.join("\n")).toMatch(/Preview will NOT match production/);
    expect(sharedSettingsPlan(stale, { NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M: "75" }, none).blockers).toEqual([]);
    const fine = [e("1", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["production"], "plain", "75"), e("2", "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M", ["preview"], "plain", "75")];
    expect(sharedSettingsPlan(fine, {}, none).blockers).toEqual([]);
    const looseSignIn = [e("3", "IBVS_REQUIRE_SIGN_IN", ["preview"], "plain", "false")];
    expect(sharedSettingsPlan(looseSignIn, {}, none).blockers.join("\n")).toMatch(/differs from the required value true/);
  });
  it("sign-in is required on Preview and a production value other than true is a blocker", () => {
    expect(sharedSettingsPlan([], {}, none).desired).toContainEqual({ key: "IBVS_REQUIRE_SIGN_IN", value: "true", type: "plain" });
    expect(sharedSettingsPlan([e("1", "IBVS_REQUIRE_SIGN_IN", ["production", "preview"], "plain", "false")], {}, none).blockers.join("\n")).toMatch(/must require sign-in/);
  });
  it("parses keys/values arrays and KEY=VALUE strings, and fails loudly on anything unknown", () => {
    expect(parsePreviewSettings(["IBVS_REQUIRE_SIGN_IN"], ["true"], "NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS=60000")).toEqual({ IBVS_REQUIRE_SIGN_IN: "true", NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS: "60000" });
    expect(() => parsePreviewSettings(["BOGUS"], ["1"])).toThrow(/Unknown preview setting "BOGUS"/);
    expect(() => parsePreviewSettings(["IBVS_REQUIRE_SIGN_IN"], [])).toThrow(/same number/);
    expect(() => parsePreviewSettings([], [], "IBVS_REQUIRE_SIGN_IN")).toThrow(/KEY=VALUE/);
  });
});

describe("items 14, 20: the Vercel client (stubbed fetch)", () => {
  type Call = { method: string; url: string; body?: any; signal?: AbortSignal | null };
  const make = (responses: Array<(c: Call) => Response>) => {
    const calls: Call[] = [];
    const doFetch = (async (url: URL, init: RequestInit) => {
      const call = { method: String(init.method), url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined, signal: init.signal };
      calls.push(call);
      return (responses.shift() ?? (() => new Response("{}", { status: 200 })))(call);
    }) as unknown as typeof fetch;
    const sleeps: number[] = [];
    return { calls, sleeps, client: new VercelClient("tok", "prj", "team", "https://api.vercel.com", doFetch, 5000, async (ms) => void sleeps.push(ms)) };
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
  it("passes a timeout signal and fails on a paginated list instead of acting on a partial view", async () => {
    const t = make([json({ envs: [], pagination: { next: 123 } })]);
    await expect(t.client.list()).rejects.toThrow(/paginated/);
    expect(t.calls[0].signal).toBeInstanceOf(AbortSignal);
  });
  it("retries after 429 honouring Retry-After", async () => {
    const t = make([json({ error: { code: "rate_limited" } }, 429, { "retry-after": "3" }), json({ envs: [] })]);
    expect(await t.client.list()).toEqual([]);
    expect(t.sleeps).toEqual([3000]);
    const failing = make([json({}, 429), json({}, 429), json({}, 429), json({}, 429)]);
    await expect(failing.client.list()).rejects.toThrow(/HTTP 429/);
  });
  it("re-lists immediately before each write, creates when absent and patches the existing Preview-only entry", async () => {
    const t = make([json({ envs: [] }), json({ id: "new" })]);
    expect(await t.client.upsertPreview("DATABASE_URL", "v", "sensitive")).toBe("created");
    expect(t.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(t.calls[1].body).toEqual({ key: "DATABASE_URL", value: "v", type: "sensitive", target: ["preview"] });
    const u = make([json({ envs: [{ id: "e1", key: "BETTER_AUTH_SECRET", target: ["preview"], type: "plain", value: "old" }] }), json({})]);
    expect(await u.client.upsertPreview("BETTER_AUTH_SECRET", "new", "sensitive")).toBe("updated");
    expect(u.calls[1].method).toBe("PATCH");
    expect(u.calls[1].body).toEqual({ value: "new", type: "sensitive" }); // an existing plain entry is converted
  });
  it("handles a 409 on create by re-listing and patching, and refuses when the conflicting entry is not Preview-only", async () => {
    const ok = make([json({ envs: [] }), json({ error: { code: "ENV_ALREADY_EXISTS" } }, 409), json({ envs: [{ id: "e9", key: "DATABASE_SCHEMA", target: ["preview"], type: "plain" }] }), json({})]);
    expect(await ok.client.upsertPreview("DATABASE_SCHEMA", "ibvs_staging", "plain")).toBe("updated");
    const bad = make([json({ envs: [] }), json({ error: { code: "ENV_ALREADY_EXISTS" } }, 409), json({ envs: [{ id: "e9", key: "DATABASE_SCHEMA", target: ["production", "preview"], type: "plain" }] })]);
    await expect(bad.client.upsertPreview("DATABASE_SCHEMA", "ibvs_staging", "plain")).rejects.toThrow(/conflicting entry/);
  });
  it("says which layer refused: a rejected token, the team, or the project; no message carries the token", async () => {
    const badToken = make([json({ error: { code: "forbidden", message: "tok is invalid" } }, 401)]);
    await expect(badToken.client.names()).rejects.toThrow(/rejected the API token \(HTTP 401\)/);
    await expect(make([json({ error: { message: "tok is invalid" } }, 401)]).client.names()).rejects.not.toThrow(/tok is/);
    // a project-scoped token cannot read the team record: accepted, the project check still decides
    const scoped = make([json({ id: "u" }), json({ error: { code: "team_unauthorized", message: "Not authorized" } }, 403), json({ name: "ooh" })]);
    expect(await scoped.client.names()).toEqual({ project: "ooh", team: expect.stringContaining("team") });
    const noTeam = make([json({ id: "u" }), json({ error: { code: "not_found" } }, 404)]);
    await expect(noTeam.client.names()).rejects.toThrow(/HTTP 404/);
    const noProject = make([json({ id: "u" }), json({ name: "T" }), json({ error: { code: "forbidden", message: "Not authorized" } }, 403)]);
    await expect(noProject.client.names()).rejects.toThrow(/Check "project access" failed/);
    // a non-401 answer on the token-only check does not stop the run on its own
    const lenient = make([json({}, 403), json({ name: "T" }), json({ name: "P" })]);
    expect(await lenient.client.names()).toEqual({ project: "P", team: "T" });
  });
  it("reads project and team names, and keeps only plain values", async () => {
    const t = make([json({ id: "u" }), json({ name: "My Team" }), json({ name: "ibvs-web" })]);
    expect(await t.client.names()).toEqual({ project: "ibvs-web", team: "My Team" });
    // read-only, and the team id is on every request except the token-only check
    expect(t.calls.map((c) => c.method)).toEqual(["GET", "GET", "GET"]);
    expect(t.calls[0].url).not.toContain("teamId=");
    expect(t.calls[1].url).toContain("teamId=team");
    expect(t.calls[2].url).toContain("teamId=team");
    const [plain, secret] = normaliseEnvs({ envs: [{ id: "1", key: "A", type: "plain", target: ["preview"], value: "x" }, { id: "2", key: "B", type: "sensitive", target: ["preview"], value: "leak" }] });
    expect(plain.value).toBe("x");
    expect(secret.value).toBeUndefined();
  });
});

// ---- Setup orchestration against PGlite and an in-memory Vercel --------------------------------------------------
class FakeVercel implements VercelLike {
  envs: VercelEnv[] = [];
  values: Record<string, string> = {};
  failOn?: string;
  constructor(private events: string[]) {}
  async names() {
    return { project: "ibvs-web", team: "Team" };
  }
  async list() {
    return structuredClone(this.envs);
  }
  async upsertPreview(key: string, value: string, type: "plain" | "sensitive") {
    if (this.failOn === key) throw new Error(`simulated Vercel failure on ${key}`);
    this.events.push(`vercel:${key}`);
    this.values[key] = value;
    const found = this.envs.find((e) => e.key === key && e.target.length === 1 && e.target[0] === "preview");
    if (found) {
      found.type = type;
      return "updated" as const;
    }
    this.envs.push({ id: `id-${this.envs.length + 1}`, key, target: ["preview"], type });
    return "created" as const;
  }
  async setTargets(id: string, target: string[]) {
    const e = this.envs.find((x) => x.id === id)!;
    e.target = target;
  }
}
const baseFlags = (over: Partial<SetupFlags> = {}): SetupFlags => ({
  whatif: false,
  skipVercel: false,
  allowNarrow: false,
  allowDifferentGps: false,
  acceptSecretRotation: false,
  rotateRolePassword: false,
  resetStagingSchema: false,
  previewOrigin: "https://ibvs-staging.example.com",
  settings: {},
  ...over,
});

describe("items 1, 7, 10, 11, 16, 23: the setup order, resumability and rotation", () => {
  const harness = async () => {
    const pg = new PGlite();
    await buildProductionLike(pg);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "ibvs-staging-state-"));
    const events: string[] = [];
    const vercel = new FakeVercel(events);
    const lines: string[] = [];
    let seedExit = 0;
    let seedInput: { stagingUrl: string; credentialsFile: string; betterAuthSecret: string } | undefined;
    const run = (flags: SetupFlags, over: { confirm?: boolean; useVercel?: boolean } = {}) =>
      runSetup({
        root: ROOT,
        stateDir,
        adminUrl: ADMIN_URL,
        admin: conn(pg),
        openRole: async () => {
          await asRole(pg);
          return { conn: conn(pg), close: async () => void (await unRole(pg)) };
        },
        roleEmulated: true,
        seed: async (input) => {
          events.push("seed");
          seedInput = input;
          return seedExit;
        },
        vercel: over.useVercel === false ? undefined : vercel,
        confirm: async () => over.confirm ?? true,
        say: (l = "") => void lines.push(l),
        addSecret: () => {},
        flags,
      });
    return { pg, stateDir, events, vercel, lines, run, setSeedExit: (n: number) => void (seedExit = n), seed: () => seedInput };
  };
  const schemaExists = async (pg: PGlite) => ((await pg.query("SELECT 1 FROM pg_namespace WHERE nspname='ibvs_staging'")).rows.length > 0);

  it("a blocked Vercel plan, or a refused confirmation, changes nothing in the database and stores no secret", async () => {
    const h = await harness();
    h.vercel.envs.push({ id: "x1", key: "IBVS_ALLOW_LOCAL_DB", target: ["preview"], type: "plain" });
    await expect(h.run(baseFlags())).rejects.toThrow(/Vercel plan has blockers; NOTHING in the database was changed/);
    expect(h.lines.join("\n")).toMatch(/BLOCKED: IBVS_ALLOW_LOCAL_DB/);
    expect(await schemaExists(h.pg)).toBe(false);
    expect((await h.pg.query("SELECT 1 FROM pg_roles WHERE rolname='ibvs_staging_app'")).rows).toHaveLength(0);
    expect(await readdir(h.stateDir)).toEqual([]);
    h.vercel.envs.length = 0;
    await expect(h.run(baseFlags(), { confirm: false })).rejects.toThrow(/Not confirmed; nothing was changed/);
    expect(await schemaExists(h.pg)).toBe(false);
    expect(await readdir(h.stateDir)).toEqual([]);
    // -WhatIf plans but changes nothing either.
    await h.run(baseFlags({ whatif: true }));
    expect(await schemaExists(h.pg)).toBe(false);
    await h.pg.close();
  }, 120000);

  it("a Vercel failure after the database steps loses no secret: the re-run reuses it, stores it before seeding, and keeps the password", async () => {
    const h = await harness();
    h.vercel.failOn = "DATABASE_URL";
    await expect(h.run(baseFlags())).rejects.toThrow(/simulated Vercel failure/);
    expect(h.events).not.toContain("seed"); // the seed (TOTP enrolment) has not run
    expect(await schemaExists(h.pg)).toBe(true);
    const first = await loadState(h.stateDir);
    expect(first?.betterAuthSecret.length).toBeGreaterThanOrEqual(32);
    expect(first?.rolePassword?.length).toBeGreaterThanOrEqual(32);
    const stateText = await readFile(path.join(h.stateDir, "secret-state"), "utf8");

    h.vercel.failOn = undefined;
    h.events.length = 0;
    const results = await h.run(baseFlags());
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await readFile(path.join(h.stateDir, "secret-state"), "utf8")).toBe(stateText); // same secret and password
    expect(h.vercel.values.BETTER_AUTH_SECRET).toBe(first!.betterAuthSecret);
    expect(decodeURIComponent(new URL(h.vercel.values.DATABASE_URL).password)).toBe(first!.rolePassword);
    expect(h.seed()?.betterAuthSecret).toBe(first!.betterAuthSecret); // TOTP enrolled with what Preview holds
    expect(h.events.indexOf("vercel:BETTER_AUTH_SECRET")).toBeGreaterThanOrEqual(0);
    expect(h.events.indexOf("vercel:BETTER_AUTH_SECRET")).toBeLessThan(h.events.indexOf("seed"));
    expect(h.vercel.envs.find((e) => e.key === "BETTER_AUTH_SECRET")?.type).toBe("sensitive");
    expect((await h.pg.query("SELECT 1 FROM ibvs_staging.schema_migrations WHERE name='seed:synthetic-v1'")).rows).toHaveLength(1);
    // The log never contains either secret.
    expect(h.lines.join("\n")).not.toContain(first!.betterAuthSecret);
    expect(h.lines.join("\n")).not.toContain(first!.rolePassword!);

    // -SkipVercel on a re-run and a plain re-run do not rotate anything.
    await h.run(baseFlags({ skipVercel: true }), { useVercel: false });
    await h.run(baseFlags());
    expect(await readFile(path.join(h.stateDir, "secret-state"), "utf8")).toBe(stateText);

    // An explicit rotation changes the password only (never the secret) and updates Vercel in the same run.
    await h.run(baseFlags({ rotateRolePassword: true }));
    const rotated = await loadState(h.stateDir);
    expect(rotated?.rolePassword).not.toBe(first!.rolePassword);
    expect(rotated?.betterAuthSecret).toBe(first!.betterAuthSecret);
    expect(decodeURIComponent(new URL(h.vercel.values.DATABASE_URL).password)).toBe(rotated!.rolePassword);

    // The role exists but the local record is gone: -SkipVercel must refuse instead of invalidating Preview.
    const { rm } = await import("node:fs/promises");
    await rm(path.join(h.stateDir, "secret-state"));
    await expect(h.run(baseFlags({ skipVercel: true, acceptSecretRotation: true }), { useVercel: false })).rejects.toThrow(/no local password record/);
    await h.pg.close();
  }, 240000);

  it("a corrupt state file stops the run before any change; a lost one with an existing secret needs -AcceptSecretRotation (N1)", async () => {
    const h = await harness();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(h.stateDir, "secret-state"), "{not json");
    await expect(h.run(baseFlags())).rejects.toBeInstanceOf(StateCorruptError);
    await expect(h.run(baseFlags())).rejects.toThrow(/unreadable or invalid.*Nothing was changed/);
    expect(await schemaExists(h.pg)).toBe(false);
    expect(h.lines.join("\n")).not.toContain("{not json");
    await writeFile(path.join(h.stateDir, "secret-state"), JSON.stringify({ betterAuthSecret: "short" }));
    await expect(h.run(baseFlags())).rejects.toBeInstanceOf(StateCorruptError);
    const { rm } = await import("node:fs/promises");
    await rm(path.join(h.stateDir, "secret-state"));
    // Lost state while Vercel already holds a Preview-only secret: stop before any write.
    h.vercel.envs.push({ id: "s1", key: "BETTER_AUTH_SECRET", target: ["preview"], type: "sensitive" });
    await expect(h.run(baseFlags())).rejects.toThrow(/-AcceptSecretRotation/);
    expect(h.lines.join("\n")).toMatch(/STOP: Vercel already has a Preview-only BETTER_AUTH_SECRET/);
    expect(await schemaExists(h.pg)).toBe(false);
    expect(await readdir(h.stateDir)).toEqual([]);
    // The explicit flag proceeds and writes a new state.
    await h.run(baseFlags({ acceptSecretRotation: true }));
    expect(await loadState(h.stateDir)).toBeDefined();
    expect(h.lines.join("\n")).toMatch(/enrolled administrator TOTP stops working/);
    // Lost again after the seed marker exists: the marker alone also stops the run.
    await rm(path.join(h.stateDir, "secret-state"));
    h.vercel.envs.length = 0;
    await expect(h.run(baseFlags())).rejects.toThrow(/-AcceptSecretRotation/);
    expect(h.lines.join("\n")).toMatch(/STOP: the staging schema was seeded earlier/);
    // The reset path needs no flag: the accounts and their TOTP are dropped with the schema.
    await h.run(baseFlags({ resetStagingSchema: true }));
    // A temporary file never survives a save.
    await saveState(h.stateDir, { betterAuthSecret: "x".repeat(48), createdAt: "now" });
    expect((await readdir(h.stateDir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    await h.pg.close();
  }, 240000);

  it("a partially seeded schema stops the run with recovery instructions; -ResetStagingSchema rebuilds only ibvs_staging", async () => {
    const h = await harness();
    h.setSeedExit(4);
    await expect(h.run(baseFlags())).rejects.toThrow(/partial seed from an earlier run/);
    h.setSeedExit(1);
    await expect(h.run(baseFlags())).rejects.toThrow(/Seeding failed \(exit 1\)/);
    const before = await fingerprintProduction(conn(h.pg));
    h.setSeedExit(0);
    await h.pg.exec("INSERT INTO ibvs_staging.organizations(id,name) VALUES ('marker-org','to be dropped') ON CONFLICT DO NOTHING");
    await h.run(baseFlags({ resetStagingSchema: true }));
    expect((await h.pg.query("SELECT 1 FROM ibvs_staging.organizations WHERE id='marker-org'")).rows).toHaveLength(0); // rebuilt
    expect((await h.pg.query("SELECT 1 FROM ibvs_staging.organizations WHERE id='stg-iraq'")).rows).toHaveLength(1);
    expect((await fingerprintProduction(conn(h.pg))).hash).toBe(before.hash);
    // A refused reset confirmation leaves the schema alone.
    await expect(
      runSetup({
        root: ROOT, stateDir: h.stateDir, adminUrl: ADMIN_URL, admin: conn(h.pg), openRole: async () => ({ conn: conn(h.pg), close: async () => {} }),
        seed: async () => 0, vercel: h.vercel, confirm: async (info) => info.action !== "reset", say: () => {}, addSecret: () => {}, flags: baseFlags({ resetStagingSchema: true }),
      }),
    ).rejects.toThrow(/Reset not confirmed/);
    expect((await h.pg.query("SELECT 1 FROM ibvs_staging.organizations WHERE id='stg-iraq'")).rows).toHaveLength(1);
    await h.pg.close();
  }, 240000);
});
