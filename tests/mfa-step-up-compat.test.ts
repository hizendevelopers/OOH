import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { evaluateAccess } from "../apps/web/src/server/mfa-gate";

// currentActor reads the step-up time in its own query, so code deployed before migration 020 keeps working:
// a missing table means "no step-up" (the window is measured from sign-in alone), and nothing else is swallowed.
const { query, getSession } = vi.hoisted(() => ({ query: vi.fn(), getSession: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../apps/web/src/server/auth", () => ({ getAuth: async () => ({ api: { getSession } }) }));
vi.mock("../apps/web/src/server/db", () => ({ getDb: async () => ({ query }) }));
const { currentActor } = await import("../apps/web/src/server/access");

const verifiedAt = new Date(Date.now() - 3 * 3600_000);
const signedIn = (minutesAgo: number) => ({
  session: { id: "session-1", createdAt: new Date(Date.now() - minutesAgo * 60_000) },
  user: { id: "admin", name: "Admin", email: "admin@example.test" },
});
const undefinedTable = Object.assign(new Error('relation "mfa_step_ups" does not exist'), { code: "42P01" });

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("IBVS_REQUIRE_SIGN_IN", "true");
  query.mockReset();
  getSession.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

it("treats a missing step-up table as no step-up: reads still work, and an old sign-in is still refused for changes", async () => {
  getSession.mockResolvedValue(signedIn(20));
  query.mockResolvedValueOnce([{ organization_id: "org", role: "admin" }]);
  query.mockResolvedValueOnce([{ enabled: true, verified_at: verifiedAt }]);
  query.mockRejectedValueOnce(undefinedTable);
  const actor = await currentActor();
  expect(actor.secondFactor).toEqual({
    enrolled: true,
    verifiedAt: verifiedAt.getTime(),
    sessionCreatedAt: expect.any(Number),
    sessionId: "session-1",
  });
  expect(evaluateAccess(actor, "ordinary")).toEqual({ allowed: true });
  expect(evaluateAccess(actor, "sensitive")).toMatchObject({ allowed: false, code: "MFA_REAUTH_REQUIRED", stepUp: true });
});

it("uses a recorded step-up for this session when the table exists", async () => {
  getSession.mockResolvedValue(signedIn(20));
  const stepUpAt = new Date(Date.now() - 60_000);
  query.mockResolvedValueOnce([{ organization_id: "org", role: "admin" }]);
  query.mockResolvedValueOnce([{ enabled: true, verified_at: verifiedAt }]);
  query.mockResolvedValueOnce([{ step_up_at: stepUpAt }]);
  const actor = await currentActor();
  expect(actor.secondFactor).toMatchObject({ stepUpAt: stepUpAt.getTime() });
  expect(query.mock.calls[2][1]).toEqual(["admin", "session-1"]);
  expect(evaluateAccess(actor, "sensitive")).toEqual({ allowed: true });
});

it("does not swallow any other database error", async () => {
  getSession.mockResolvedValue(signedIn(1));
  query.mockResolvedValueOnce([{ organization_id: "org", role: "admin" }]);
  query.mockResolvedValueOnce([{ enabled: true, verified_at: verifiedAt }]);
  query.mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "42501" }));
  await expect(currentActor()).rejects.toMatchObject({ code: "42501" });
});

it("does not look up step-ups for workers", async () => {
  getSession.mockResolvedValue({ ...signedIn(1), user: { id: "worker", name: "W", email: "w@example.test" } });
  query.mockResolvedValueOnce([{ organization_id: "org", role: "worker" }]);
  query.mockResolvedValueOnce([{ enabled: false, verified_at: null }]);
  await expect(currentActor()).resolves.toMatchObject({ role: "worker" });
  expect(query).toHaveBeenCalledTimes(2);
});
