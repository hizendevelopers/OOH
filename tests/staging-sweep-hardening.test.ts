/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows */
// Audit items A1 (SECURITY DEFINER functions are never allow-listed automatically) and A2 (the default sweep allow-list is
// trusted only after catalog verification). PGlite has no PostGIS, so an "extension-owned" object is simulated by inserting the
// pg_extension and pg_depend rows that CREATE EXTENSION would create (superuser catalog DML); the decision function is also
// unit-tested with injected facts.
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { ROOT, buildProductionLike, conn, runProvision } from "./staging-fixture";
import {
  DEFAULT_SWEEP_ALLOW,
  STAGING_ROLE,
  adminSideChecks,
  buildPlan,
  parseAllowEntries,
  roleSideChecks,
  splitAllowList,
  stagingMigrate,
  verifyDefaultAllow,
} from "../scripts/staging-lib";

const asRole = (pg: PGlite) => pg.exec(`SET ROLE ${STAGING_ROLE}; SET search_path = ibvs_staging, extensions, public`);
const unRole = (pg: PGlite) => pg.exec("RESET ROLE; RESET search_path");
const REL = "no table, view, materialized view or foreign table";
const DEFINER = "no executable SECURITY DEFINER function";

async function setup() {
  const pg = new PGlite();
  await buildProductionLike(pg);
  await runProvision(pg);
  const c = conn(pg);
  await stagingMigrate(c, await buildPlan(ROOT));
  const run = async (allowRelations?: string[]) => {
    await asRole(pg);
    try {
      return await roleSideChecks(c, { emulated: true, allowRelations });
    } finally {
      await unRole(pg);
    }
  };
  return { pg, c, run };
}
const find = (r: { results: any[] }, prefix: string) => r.results.find((x) => x.name.startsWith(prefix))!;
// What CREATE EXTENSION records: a pg_extension row and a deptype 'e' dependency from the object.
const adopt = (pg: PGlite, ext: string, oid: number, objs: string[]) =>
  pg.exec(
    `INSERT INTO pg_extension(oid, extname, extowner, extnamespace, extrelocatable, extversion) SELECT ${oid}, '${ext}', (SELECT oid FROM pg_roles WHERE rolname=current_user), 2200, false, '1.0' WHERE NOT EXISTS (SELECT 1 FROM pg_extension WHERE oid=${oid});` +
      objs.map((o) => `INSERT INTO pg_depend(classid,objid,objsubid,refclassid,refobjid,refobjsubid,deptype) VALUES ('pg_class'::regclass, '${o}'::regclass::oid, 0, 'pg_extension'::regclass, ${oid}, 0, 'e');`).join(""),
  );

describe("A2: verifyDefaultAllow (pure decision)", () => {
  const ok = { schema: "public", rel: "spatial_ref_sys", kind: "r", exts: ["postgis"], writable: false };
  it("trusts only the exact extension-owned, read-only object", () => {
    expect(verifyDefaultAllow(ok).ok).toBe(true);
    expect(verifyDefaultAllow({ ...ok, exts: null })).toMatchObject({ ok: false, reason: expect.stringContaining("not owned by any extension") });
    expect(verifyDefaultAllow({ ...ok, exts: undefined }).ok).toBe(false);
    expect(verifyDefaultAllow({ ...ok, exts: ["hstore"] })).toMatchObject({ ok: false, reason: expect.stringContaining("expected postgis") });
    expect(verifyDefaultAllow({ ...ok, exts: ["postgis", "hstore"] }).ok).toBe(false);
    expect(verifyDefaultAllow({ ...ok, kind: "v" })).toMatchObject({ ok: false, reason: expect.stringContaining("relkind") });
    expect(verifyDefaultAllow({ ...ok, schema: "other" }).ok).toBe(false);
    expect(verifyDefaultAllow({ ...ok, rel: "Spatial_Ref_Sys" }).ok).toBe(false);
    expect(verifyDefaultAllow({ ...ok, writable: true })).toMatchObject({ ok: false, reason: expect.stringContaining("read-only") });
    expect(verifyDefaultAllow({ ...ok, writable: null }).ok).toBe(false);
    expect(verifyDefaultAllow({ schema: "extensions", rel: "pg_stat_statements", kind: "v", exts: ["pg_stat_statements"], writable: false }).ok).toBe(true);
    expect(verifyDefaultAllow({ schema: "extensions", rel: "pg_stat_statements", kind: "v", exts: ["postgis"], writable: false }).ok).toBe(false);
    expect(DEFAULT_SWEEP_ALLOW).toContain("public.spatial_ref_sys");
  });
});

describe("A2: default allow-list against the catalogs (PGlite)", () => {
  it("rejects a same-named ordinary table, accepts an extension-owned read-only one, rejects wrong extension and writable ones", async () => {
    const { pg, c, run } = await setup();
    await pg.exec("CREATE TABLE public.spatial_ref_sys(srid int); GRANT SELECT ON public.spatial_ref_sys TO PUBLIC");
    let rel = find(await run(), REL);
    expect(rel.status).toBe("fail");
    expect(rel.detail).toContain("public.spatial_ref_sys");
    expect(rel.detail).toContain("NOT trusted");
    expect(find(await adminSideChecks(c), REL).status).toBe("fail");
    // Owned by the postgis extension and read-only: trusted, reported with the verification.
    await adopt(pg, "postgis", 990001, ["public.spatial_ref_sys"]);
    let r = await run();
    expect(find(r, REL).status).toBe("pass");
    expect(find(r, "allow-listed readable relations").detail).toContain("verified: extension postgis");
    expect(find(await adminSideChecks(c), REL).status).toBe("pass");
    // Writable by the staging role: no longer trusted even though an extension owns it.
    await pg.exec(`GRANT INSERT ON public.spatial_ref_sys TO ${STAGING_ROLE}`);
    rel = find(await run(), REL);
    expect(rel.status).toBe("fail");
    expect(rel.detail).toContain("must be read-only");
    await pg.exec(`REVOKE INSERT ON public.spatial_ref_sys FROM ${STAGING_ROLE}`);
    expect(find(await run(), REL).status).toBe("pass");
    // Column-level write also counts.
    await pg.exec(`GRANT UPDATE (srid) ON public.spatial_ref_sys TO ${STAGING_ROLE}`);
    expect(find(await run(), REL).status).toBe("fail");
    await pg.exec(`REVOKE UPDATE (srid) ON public.spatial_ref_sys FROM ${STAGING_ROLE}`);
    // Wrong extension.
    await pg.exec("DELETE FROM pg_depend WHERE objid='public.spatial_ref_sys'::regclass::oid AND deptype='e'");
    await adopt(pg, "somethingelse", 990002, ["public.spatial_ref_sys"]);
    rel = find(await run(), REL);
    expect(rel.status).toBe("fail");
    expect(rel.detail).toContain("expected postgis");
    // An owner-supplied entry stays name based, is reported verbatim, and approves it.
    r = await run(["public.spatial_ref_sys"]);
    expect(find(r, REL).status).toBe("pass");
    expect(find(r, "owner-supplied").detail).toBe("public.spatial_ref_sys");
    await pg.close();
  }, 120000);
});

describe("A1: SECURITY DEFINER functions", () => {
  it("parses and validates allow entries", () => {
    expect(splitAllowList("public.t, public.f(int,text),x.y")).toEqual(["public.t", "public.f(int,text)", "x.y"]);
    expect(parseAllowEntries(["public.f( integer , text )"])[0]).toMatchObject({ kind: "function", key: "public.f(integer, text)" });
    expect(parseAllowEntries(["public.f()"])[0].kind).toBe("function");
    expect(parseAllowEntries(["public.t"])[0].kind).toBe("relation");
    for (const bad of ["f", "public.f(", "public.f(int,)", "public.f(int);drop", "a.b.c", "public.f(int) x", "public.f(a'b)"]) expect(() => parseAllowEntries([bad])).toThrow(/Invalid allow entry/);
  });

  it("lists exact identity, owner flags, grantees, search_path, language and checklist; never auto-allows; overloads need the full identity", async () => {
    const { pg, c, run } = await setup();
    await pg.exec(`
      CREATE FUNCTION public.dfn(a int) RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;
      CREATE FUNCTION public.dfn(a text, b int) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 2 $$;
      COMMENT ON FUNCTION public.dfn(int) IS E'first line of comment\\nsecond line SECRETWORD';
    `);
    const fail = find(await run(), DEFINER);
    expect(fail.status).toBe("fail");
    const d = fail.detail as string;
    expect(d).toContain("public.dfn(integer)");
    expect(d).toContain("public.dfn(text, integer)");
    expect(d).toMatch(/oid=\d+/);
    expect(d).toContain("owner=postgres");
    expect(d).toContain("superuser=true");
    expect(d).toContain("bypassrls=");
    expect(d).toContain("owner_reaches_ibvs=true");
    expect(d).toContain("language=sql");
    expect(d).toContain("EXECUTE_grantees=");
    expect(d).toContain("PUBLIC");
    expect(d).toContain("search_path=NOT PINNED");
    expect(d).toContain("search_path=pinned (pg_catalog)");
    expect(d).toContain("source_chars=");
    expect(d).toContain("first line of comment");
    expect(d).not.toContain("SECRETWORD");
    expect(d).not.toContain("SELECT 1");
    expect(d).toContain("Supabase-managed helpers");
    expect(d).toMatch(/1\. Owner[\s\S]*2\. Purpose[\s\S]*3\. search_path[\s\S]*4\. Grantees/);
    expect(find(await adminSideChecks(c), DEFINER).status).toBe("fail");
    // A bare name does not allow-list a function, and the failure says so, naming the overload count.
    const bare = find(await run(["public.dfn"]), DEFINER);
    expect(bare.status).toBe("fail");
    expect(bare.detail).toContain("A bare name does not allow-list a function");
    expect(bare.detail).toContain("2 overload(s)");
    // Approving one overload leaves the other blocked.
    const one = find(await run(["public.dfn(int)"]), DEFINER);
    expect(one.status).toBe("fail");
    expect(one.detail).toContain("1 found");
    expect(one.detail).toContain("public.dfn(text, integer)");
    expect(one.detail).not.toContain("public.dfn(integer)");
    // Both approved by full identity: passes, and the entries are reported verbatim.
    const both = await run(["public.dfn(int)", "public.dfn(text,int)"]);
    expect(find(both, DEFINER).status).toBe("pass");
    expect(find(both, "owner-supplied").detail).toBe("public.dfn(int), public.dfn(text,int)");
    expect(both.results.filter((r) => r.status === "fail")).toEqual([]);
    // A stale or wrong entry fails closed instead of being ignored.
    const stale = find(await run(["public.dfn(int)", "public.dfn(text,int)", "public.nosuch(int)"]), "every function entry");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toContain("public.nosuch(int)");
    // A malformed entry is rejected outright.
    await expect(run(["public.dfn(int"])).rejects.toThrow(/Invalid allow entry/);
    await pg.close();
  }, 120000);

  it("a new unknown definer is never trusted because a similar one was approved, nor by name or schema", async () => {
    const { pg, run } = await setup();
    await pg.exec("CREATE FUNCTION public.ok_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$");
    expect(find(await run(["public.ok_fn()"]), DEFINER).status).toBe("pass");
    await pg.exec("CREATE FUNCTION public.ok_fn(x int) RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$; CREATE FUNCTION public.other() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$");
    const r = find(await run(["public.ok_fn()"]), DEFINER);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("public.ok_fn(integer)");
    expect(r.detail).toContain("public.other()");
    expect(r.detail).not.toMatch(/public\.ok_fn\(\) oid/);
    await pg.close();
  }, 120000);
});
