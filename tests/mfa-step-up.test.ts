import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { testDirectory } from "../scripts/test-directory";
import { migrate } from "../scripts/migrate";
import { closeDb, getDb } from "../apps/web/src/server/db";
import { provision } from "../apps/web/src/server/provision";
import { createAuth } from "../apps/web/src/server/auth";
import { evaluateAccess, SECOND_FACTOR_WINDOW_SECONDS, type ServerActor } from "../apps/web/src/server/mfa-gate";
import { STEP_UP_LOCKOUT, STEP_UP_RATE_LIMIT, stepUp } from "../apps/web/src/server/mfa-step-up";

// Real better-auth sessions, a real two-factor enrollment, the real gate and the real routes. Only the Next.js
// request context is replaced: headers() returns the cookies of whichever browser the test is acting as.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));

const { currentActor } = await import("../apps/web/src/server/access");
const stepUpRoute = await import("../apps/web/src/app/api/security/step-up/route");
const apiRoute = await import("../apps/web/src/app/api/[...path]/route");

const org = "step-up-org";
const origin = "http://localhost:3000";
const password = randomBytes(24).toString("base64url");
const MINUTE = 60 * 1000;
let auth: Awaited<ReturnType<typeof createAuth>>;
let adminId = "";
let workerId = "";
let secret = "";
let backupCodes: string[] = [];
const faceIds: string[] = [];

// A browser: a cookie jar fed from Set-Cookie headers.
class Browser {
  jar = new Map<string, string>();
  absorb(headers: Headers) {
    for (const line of headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  headers(extra: Record<string, string> = {}) {
    return new Headers({ ...extra, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") });
  }
  use() {
    request.headers = this.headers();
    return this;
  }
}

// The setup URI carries the secret base32-encoded. The plugin's own generator takes the decoded secret.
function base32Decode(input: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    value = ((value << 5) | index) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out).toString("utf8");
}
const totp = async () => (await auth.api.generateTOTP({ body: { secret } })).code;

async function signIn(email: string) {
  const browser = new Browser();
  const first = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  browser.absorb(first.headers);
  if ((first.response as { twoFactorRedirect?: boolean }).twoFactorRedirect) {
    const second = await auth.api.verifyTOTP({ body: { code: await totp() }, headers: browser.headers(), returnHeaders: true });
    browser.absorb(second.headers);
  }
  return browser;
}

async function postStepUp(browser: Browser, body: unknown, from = origin) {
  browser.use();
  const response = await stepUpRoute.POST(
    new Request(`${origin}/api/security/step-up`, {
      method: "POST",
      headers: browser.headers({ origin: from, "content-type": "application/json" }),
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
}

async function postApi(browser: Browser, path: string, body: unknown) {
  browser.use();
  const response = await apiRoute.POST(
    new Request(`${origin}/api/${path}`, {
      method: "POST",
      headers: browser.headers({ origin, "content-type": "application/json" }),
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const auditRows = async () =>
  (await getDb()).query<{ id: string; action: string; detail: { outcome: string; reason?: string; method: string } }>(
    "SELECT id,action,detail FROM audit_events WHERE organization_id=$1 AND action='mfa.step_up' ORDER BY created_at, id",
    [org],
  );
// Audit rows added since an earlier read. Rows written in the same instant have no defined order, so compare as a set.
async function auditAddedSince(before: { id: string }[]) {
  const seen = new Set(before.map((row) => row.id));
  return (await auditRows()).filter((row) => !seen.has(row.id)).map(({ action, detail }) => ({ action, detail }));
}

// Moves the application clock. Session creation, codes and step-up records all use it, so they stay consistent.
let clock = Date.now();
function advance(ms: number) {
  clock += ms;
  vi.setSystemTime(clock);
}

beforeAll(async () => {
  delete process.env.DATABASE_URL;
  process.env.IBVS_LOCAL_DB = await testDirectory("mfa-step-up-");
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString("base64url");
  process.env.IBVS_REQUIRE_SIGN_IN = "true";
  await migrate();
  const db = await getDb();
  await db.query("INSERT INTO organizations(id,name) VALUES($1,$1)", [org]);
  adminId = (await provision({ name: "Step Admin", email: "step-admin@qa.invalid", password, role: "admin", organizationId: org })).id;
  workerId = (await provision({ name: "Step Worker", email: "step-worker@qa.invalid", password, role: "worker", organizationId: org })).id;
  auth = await createAuth();
  // Enroll the administrator exactly as the Security page does: enable, then verify one code.
  const enrolling = await signIn("step-admin@qa.invalid");
  const enabled = await auth.api.enableTwoFactor({ body: { password }, headers: enrolling.headers() });
  if (enabled.method !== "totp") throw new Error("Expected TOTP enrollment");
  secret = base32Decode(new URL(enabled.totpURI).searchParams.get("secret")!);
  backupCodes = enabled.backupCodes;
  await auth.api.verifyTOTP({ body: { code: await totp() }, headers: enrolling.headers() });
  // Sites to assign, so a real sensitive change can be attempted.
  await db.query("INSERT INTO billboard_structures(id,organization_id,code,city,zone) VALUES('st-1',$1,'ST-1','Baghdad','Z')", [org]);
  for (let i = 0; i < 3; i++) {
    const id = crypto.randomUUID();
    await db.query(
      "INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) VALUES($1,$2,'st-1',$3,'N','Step-up face',false)",
      [id, org, `F-${i}`],
    );
    faceIds.push(id);
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  // Later than the enrollment, so sessions made from here on passed the second factor after enrollment.
  clock = Date.now();
  advance(2000);
});
afterEach(() => {
  request.headers = new Headers();
});
afterAll(async () => {
  vi.useRealTimers();
  await closeDb();
});

it("keeps the sensitive window at exactly 15 minutes", () => {
  expect(SECOND_FACTOR_WINDOW_SECONDS).toBe(15 * 60);
  const now = Date.parse("2027-01-31T12:00:00.000Z");
  const base = { enrolled: true, verifiedAt: now - 60 * MINUTE, sessionCreatedAt: now - 60 * MINUTE };
  const admin = (stepUpAt?: number): ServerActor => ({
    id: "a",
    organizationId: "o",
    role: "admin",
    name: "A",
    email: "a@example.invalid",
    secondFactor: { ...base, sessionId: "s", ...(stepUpAt === undefined ? {} : { stepUpAt }) },
  });
  // A step-up exactly 15 minutes ago still counts; one millisecond later it does not.
  expect(evaluateAccess(admin(now - 15 * MINUTE), "sensitive", { now })).toEqual({ allowed: true });
  expect(evaluateAccess(admin(now - 15 * MINUTE - 1), "sensitive", { now })).toMatchObject({ allowed: false, code: "MFA_REAUTH_REQUIRED", stepUp: true });
  // Without a step-up the expired sign-in is refused, and the refusal says a step-up can clear it.
  expect(evaluateAccess(admin(), "sensitive", { now })).toMatchObject({ allowed: false, code: "MFA_REAUTH_REQUIRED", stepUp: true });
  // A step-up dated in the future, or before the authenticator was verified, is ignored (fails closed).
  expect(evaluateAccess(admin(now + 10 * MINUTE), "sensitive", { now })).toMatchObject({ allowed: false });
  const replaced: ServerActor = { ...admin(now - MINUTE), secondFactor: { ...base, verifiedAt: now - 30 * MINUTE, sessionCreatedAt: now - 20 * MINUTE, stepUpAt: now - 40 * MINUTE } };
  expect(evaluateAccess(replaced, "sensitive", { now })).toMatchObject({ allowed: false });
  // A step-up never repairs a session that predates enrollment, or one with missing facts.
  const predates: ServerActor = { ...admin(now - MINUTE), secondFactor: { ...base, verifiedAt: now - 5 * MINUTE, sessionCreatedAt: now - 10 * MINUTE, stepUpAt: now - MINUTE } };
  expect(evaluateAccess(predates, "sensitive", { now })).toMatchObject({ allowed: false, code: "MFA_REAUTH_REQUIRED" });
  expect((evaluateAccess(predates, "sensitive", { now }) as { stepUp?: true }).stepUp).toBeUndefined();
  const missing: ServerActor = { ...admin(now - MINUTE), secondFactor: { enrolled: true, verifiedAt: base.verifiedAt, sessionCreatedAt: null, stepUpAt: now - MINUTE } };
  expect(evaluateAccess(missing, "sensitive", { now })).toMatchObject({ allowed: false, code: "MFA_REAUTH_REQUIRED" });
});

it("refuses a change from an expired session without a step-up, with a machine-readable code", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  const refused = await postApi(browser, "assignments", { faceIds: [faceIds[0]], workerId, dueDate: "2027-02-01" });
  expect(refused).toMatchObject({ status: 403, body: { code: "MFA_REAUTH_REQUIRED", action: "mfa_step_up_required" } });
  const [{ n }] = await (await getDb()).query<{ n: string }>("SELECT count(*)::text AS n FROM assignments WHERE organization_id=$1", [org]);
  expect(n).toBe("0");
});

it("refreshes the window for this session after a valid authenticator code, for exactly 15 more minutes", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  const before = await auditRows();
  const result = await postStepUp(browser, { code: await totp() });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ ok: true, method: "totp", windowSeconds: 900 });
  expect(Date.parse(result.body.sensitiveUntil as string) - Date.parse(result.body.verifiedAt as string)).toBe(15 * MINUTE);
  expect(await auditAddedSince(before)).toEqual([{ action: "mfa.step_up", detail: { outcome: "success", method: "totp", windowSeconds: 900 } }]);
  // The change now goes through.
  expect(await postApi(browser, "assignments", { faceIds: [faceIds[0]], workerId, dueDate: "2027-02-01" })).toMatchObject({ status: 201 });
  // The step-up gives the same 15 minutes, no more.
  advance(14 * MINUTE);
  browser.use();
  expect(evaluateAccess(await currentActor(), "sensitive")).toEqual({ allowed: true });
  advance(2 * MINUTE);
  expect(await postApi(browser, "assignments", { faceIds: [faceIds[1]], workerId, dueDate: "2027-02-01" })).toMatchObject({
    status: 403,
    body: { action: "mfa_step_up_required" },
  });
});

it("binds the step-up to the session that made it: another session of the same administrator is not refreshed", async () => {
  const first = await signIn("step-admin@qa.invalid");
  const second = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  expect((await postStepUp(first, { code: await totp() })).status).toBe(200);
  first.use();
  expect(evaluateAccess(await currentActor(), "sensitive")).toEqual({ allowed: true });
  second.use();
  const other = await currentActor();
  expect(other.secondFactor).not.toHaveProperty("stepUpAt");
  expect(evaluateAccess(other, "sensitive")).toMatchObject({ allowed: false, stepUp: true });
});

it("rejects and audits an invalid code, and a reused code, without refreshing anything", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  const before = await auditRows();
  const wrong = String((Number(await totp()) + 500000) % 1000000).padStart(6, "0");
  expect(await postStepUp(browser, { code: wrong })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
  browser.use();
  expect(evaluateAccess(await currentActor(), "sensitive")).toMatchObject({ allowed: false });
  // A good code works once; the same code again is refused as a replay.
  const code = await totp();
  expect((await postStepUp(browser, { code })).status).toBe(200);
  expect(await postStepUp(browser, { code })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
  const added = (await auditAddedSince(before)).map((row) => [row.detail.outcome, row.detail.reason ?? null]);
  expect(added).toHaveLength(3);
  expect(added).toEqual(
    expect.arrayContaining([
      ["failure", "invalid_code"],
      ["success", null],
      ["failure", "code_reused"],
    ]),
  );
  // Malformed input is refused before any attempt is spent.
  expect(await postStepUp(browser, { code: "12ab56" })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_INPUT" } });
  expect(await postStepUp(browser, { code: "123456", extra: true })).toMatchObject({ status: 422 });
});

it("accepts a one-time backup code once", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  const code = backupCodes[0];
  expect(await postStepUp(browser, { method: "backup_code", code })).toMatchObject({ status: 200, body: { method: "backup_code" } });
  // Using a backup code does not move the authenticator's verification time, so the session stays valid.
  browser.use();
  expect(evaluateAccess(await currentActor(), "sensitive")).toEqual({ allowed: true });
  advance(MINUTE);
  expect(await postStepUp(browser, { method: "backup_code", code })).toMatchObject({ status: 422, body: { code: "STEP_UP_INVALID_CODE" } });
});

it("refuses cross-origin and non-JSON requests", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  expect(await postStepUp(browser, { code: await totp() }, "https://evil.example")).toMatchObject({ status: 403, body: { error: "Same-origin request required" } });
  browser.use();
  const response = await stepUpRoute.POST(
    new Request(`${origin}/api/security/step-up`, { method: "POST", headers: browser.headers({ origin, "content-type": "text/plain" }), body: "{}" }),
  );
  expect(response.status).toBe(415);
  // No session at all.
  const anonymous = new Browser();
  expect((await postStepUp(anonymous, { code: "123456" })).status).toBe(401);
});

it("rate-limits attempts per account and locks out repeated failures", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  const wrong = async () => String((Number(await totp()) + 1) % 1000000).padStart(6, "0");
  for (let i = 0; i < STEP_UP_RATE_LIMIT.max; i++) expect((await postStepUp(browser, { code: await wrong() })).status).toBe(422);
  const limited = await postStepUp(browser, { code: await totp() });
  expect(limited).toMatchObject({ status: 429, body: { code: "STEP_UP_RATE_LIMITED" } });
  expect(limited.headers.get("Retry-After")).toBe("60");
  // A second session does not get a fresh budget: the limit is per account.
  const other = await signIn("step-admin@qa.invalid");
  expect(await postStepUp(other, { code: await totp() })).toMatchObject({ status: 429, body: { code: "STEP_UP_RATE_LIMITED" } });
  // Keep failing up to the lockout threshold, a minute apart so only the lockout applies.
  for (let failures = STEP_UP_RATE_LIMIT.max; failures < STEP_UP_LOCKOUT.maxFailures; failures++) {
    advance(MINUTE);
    expect((await postStepUp(browser, { code: await wrong() })).status).toBe(422);
  }
  advance(MINUTE);
  const locked = await postStepUp(browser, { code: await totp() });
  expect(locked).toMatchObject({ status: 429, body: { code: "STEP_UP_LOCKED" } });
  const reasons = (await auditRows()).map((row) => row.detail.reason);
  expect(reasons).toContain("rate_limited");
  expect(reasons).toContain("locked");
  // After the lockout period the correct code works again.
  advance(STEP_UP_LOCKOUT.windowSeconds * 1000 + MINUTE);
  const fresh = await signIn("step-admin@qa.invalid");
  advance(16 * MINUTE);
  expect((await postStepUp(fresh, { code: await totp() })).status).toBe(200);
});

it("does not affect worker accounts, and refuses a step-up for them", async () => {
  const browser = await signIn("step-worker@qa.invalid");
  browser.use();
  const worker = await currentActor();
  expect(worker.role).toBe("worker");
  advance(16 * MINUTE);
  expect(evaluateAccess(await currentActor(), "sensitive")).toEqual({ allowed: true });
  expect(await postStepUp(browser, { code: "123456" })).toMatchObject({ status: 403 });
  // The service refuses directly as well, without calling the verifier.
  const verify = vi.fn(async () => true);
  await expect(stepUp(worker, { code: "123456" }, verify)).rejects.toMatchObject({ status: 403 });
  expect(verify).not.toHaveBeenCalled();
});

it("never repairs a session that needs a full sign-in, and never calls the verifier for one", async () => {
  const verify = vi.fn(async () => true);
  const base = { id: adminId, organizationId: org, role: "admin" as const, name: "A", email: "step-admin@qa.invalid" };
  const now = Date.now();
  await expect(stepUp({ ...base }, { code: "123456" }, verify)).rejects.toMatchObject({ status: 403, code: "STEP_UP_NOT_AVAILABLE" });
  await expect(stepUp({ ...base, secondFactor: { localOpen: true } }, { code: "123456" }, verify)).rejects.toMatchObject({ status: 403 });
  await expect(
    stepUp({ ...base, secondFactor: { enrolled: false, verifiedAt: null, sessionCreatedAt: now, sessionId: "x" } }, { code: "123456" }, verify),
  ).rejects.toMatchObject({ code: "MFA_SETUP_REQUIRED" });
  await expect(
    stepUp({ ...base, secondFactor: { enrolled: true, verifiedAt: now - MINUTE, sessionCreatedAt: now - 5 * MINUTE, sessionId: "x" } }, { code: "123456" }, verify),
  ).rejects.toMatchObject({ code: "MFA_REAUTH_REQUIRED" });
  await expect(
    stepUp({ ...base, secondFactor: { enrolled: true, verifiedAt: now - 60 * MINUTE, sessionCreatedAt: now - 30 * MINUTE } }, { code: "123456" }, verify),
  ).rejects.toMatchObject({ code: "MFA_REAUTH_REQUIRED" });
  expect(verify).not.toHaveBeenCalled();
});

it("keeps step-up history append-only", async () => {
  const db = await getDb();
  await expect(db.query("UPDATE mfa_step_ups SET verified_at=now()")).rejects.toThrow(/Immutable/);
  await expect(db.query("DELETE FROM mfa_step_up_attempts")).rejects.toThrow(/Immutable/);
});

// Over HTTP, as a browser would call them.
async function authHttp(browser: Browser, path: string, body: unknown) {
  const response = await auth.handler(
    new Request(`${origin}/api/auth${path}`, {
      method: "POST",
      headers: browser.headers({ origin, "content-type": "application/json" }),
      body: JSON.stringify(body),
    }),
  );
  browser.absorb(response.headers);
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}

it("closes the plugin's in-session code check over HTTP once enrolled, so it cannot be used to guess codes", async () => {
  const browser = await signIn("step-admin@qa.invalid");
  expect(await authHttp(browser, "/two-factor/verify-totp", { code: await totp() })).toMatchObject({
    status: 403,
    body: { message: expect.stringContaining("step-up") },
  });
  expect((await authHttp(browser, "/two-factor/verify-backup-code", { code: backupCodes[1] })).status).toBe(403);
  // The backup code was not consumed by the refused request: it still works for a step-up.
  advance(16 * MINUTE);
  expect((await postStepUp(browser, { method: "backup_code", code: backupCodes[1] })).status).toBe(200);
});

it("still lets the sign-in second step and a first enrollment use those endpoints over HTTP", async () => {
  // Sign-in: password, then the authenticator code, with no session in between.
  advance(MINUTE);
  const browser = new Browser();
  const first = await authHttp(browser, "/sign-in/email", { email: "step-admin@qa.invalid", password });
  expect(first).toMatchObject({ status: 200, body: { twoFactorRedirect: true } });
  const second = await authHttp(browser, "/two-factor/verify-totp", { code: await totp(), trustDevice: false });
  expect(second.status).toBe(200);
  browser.use();
  expect((await currentActor()).role).toBe("admin");
  // Enrollment of a new administrator: the authenticator is not verified yet, so the in-session check is allowed.
  await provision({ name: "Second Admin", email: "step-admin-2@qa.invalid", password, role: "admin", organizationId: org });
  const enrolling = new Browser();
  expect((await authHttp(enrolling, "/sign-in/email", { email: "step-admin-2@qa.invalid", password })).status).toBe(200);
  const enabled = await authHttp(enrolling, "/two-factor/enable", { password });
  expect(enabled.status).toBe(200);
  const secondSecret = base32Decode(new URL(enabled.body!.totpURI as string).searchParams.get("secret")!);
  const code = (await auth.api.generateTOTP({ body: { secret: secondSecret } })).code;
  expect((await authHttp(enrolling, "/two-factor/verify-totp", { code, trustDevice: false })).status).toBe(200);
  const [row] = await (await getDb()).query<{ verified: boolean }>(
    'SELECT t.verified FROM "twoFactor" t JOIN "user" u ON u.id=t."userId" WHERE u.email=$1',
    ["step-admin-2@qa.invalid"],
  );
  expect(row.verified).toBe(true);
});
