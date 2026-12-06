import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isAPIError } from "better-auth/api";
import { getAuth } from "./auth";
import { getDb } from "./db";
import { ApiError, audit } from "./service";
import { evaluateAccess, MfaError, SECOND_FACTOR_WINDOW_SECONDS, type ServerActor } from "./mfa-gate";

// Step-up re-verification (IBVS-007). An administrator whose sensitive-change window has passed re-enters an
// authenticator code, or a one-time backup code, without signing out. The server checks the code against the
// account's enrolled authenticator, records the success against this user and this session, and the gate then
// measures the same fixed window from the newer of the sign-in and the step-up. The window length never changes.
// Fails closed: a missing or unusable session, an unenrolled account, or any doubt refuses the step-up.

// Per account, across sessions, stored in the database like the sign-in limits in auth.ts (60-second window).
export const STEP_UP_RATE_LIMIT = { windowSeconds: 60, max: 5 } as const;
// Consecutive failures since the last success, within this period, lock step-up for the period.
// The same defaults the two-factor plugin uses for sign-in (10 failures, 15 minutes).
export const STEP_UP_LOCKOUT = { windowSeconds: 15 * 60, maxFailures: 10 } as const;
// A TOTP code stays valid for about 90 seconds; one already used for a step-up is refused for longer than that.
const REPLAY_WINDOW_SECONDS = 180;

export type StepUpMethod = "totp" | "backup_code";
// Checks a code against the signed-in account's enrolled authenticator. True only for a valid code.
export type StepUpVerifier = (method: StepUpMethod, code: string) => Promise<boolean>;

export const stepUpInput = z
  .object({
    method: z.enum(["totp", "backup_code"]).default("totp"),
    code: z.string().max(64),
  })
  .strict()
  .transform((value) => ({
    method: value.method,
    // Authenticator apps show "123 456"; spaces carry no meaning in either kind of code.
    code: value.code.replace(/\s+/g, ""),
  }))
  .refine((value) => (value.method === "totp" ? /^\d{6}$/.test(value.code) : /^[A-Za-z0-9-]{4,64}$/.test(value.code)), {
    message: "Enter the code from your authenticator app",
    path: ["code"],
  });

export type StepUpErrorCode =
  | "STEP_UP_INVALID_CODE"
  | "STEP_UP_RATE_LIMITED"
  | "STEP_UP_LOCKED"
  | "STEP_UP_NOT_AVAILABLE";

export class StepUpError extends ApiError {
  constructor(
    status: number,
    message: string,
    public readonly code: StepUpErrorCode,
    public readonly retryAfterSeconds?: number,
  ) {
    super(status, message);
  }
}

export type StepUpResult = {
  ok: true;
  method: StepUpMethod;
  verifiedAt: string;
  // When sensitive changes need another step-up: verifiedAt plus the unchanged window.
  sensitiveUntil: string;
  windowSeconds: number;
};

const iso = (ms: number) => new Date(ms).toISOString();
const codeHash = (userId: string, code: string) =>
  createHash("sha256").update(`ibvs-step-up\u0000${userId}\u0000${code}`).digest("hex");

export async function stepUp(
  actor: ServerActor,
  input: { method?: StepUpMethod; code: string },
  verify: StepUpVerifier,
): Promise<StepUpResult> {
  // Workers have no administrator second-factor window, so there is nothing to step up.
  if (actor.role !== "admin") throw new ApiError(403, "Administrator access required");
  const state = actor.secondFactor;
  if (!state || "localOpen" in state)
    throw new StepUpError(403, "Re-verification needs a signed-in session.", "STEP_UP_NOT_AVAILABLE");
  // The session itself must be one that passed the second factor after enrollment. Step-up refreshes the
  // sensitive window only; it never repairs a session that needs a full sign-in or enrollment.
  const ordinary = evaluateAccess(actor, "ordinary");
  if (!ordinary.allowed) throw new MfaError(ordinary.status, ordinary.message, ordinary.code);
  const sessionId = state.sessionId;
  if (!sessionId) throw new MfaError(403, "Sign in again with your authenticator code.", "MFA_REAUTH_REQUIRED");
  const parsed = stepUpInput.parse(input);
  const db = await getDb();
  const lockKey = `ibvs-step-up:${actor.id}`;
  // Times come from the application clock, the same clock that stamps session creation, so the gate compares
  // like with like. The database stores them; nothing comes from the client.
  const started = Date.now();

  // Reserve the attempt under a per-account lock, so concurrent requests cannot exceed the limits.
  const reservation = await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
    const [counts] = await tx.query<{ recent: number; failures: number }>(
      `SELECT
         count(*) FILTER (WHERE a.created_at > $2::timestamptz)::int AS recent,
         count(*) FILTER (WHERE s.id IS NULL AND a.created_at > coalesce(
           (SELECT max(x.verified_at) FROM mfa_step_ups x WHERE x.user_id = $1), '-infinity'::timestamptz))::int AS failures
       FROM mfa_step_up_attempts a LEFT JOIN mfa_step_ups s ON s.attempt_id = a.id
       WHERE a.user_id = $1 AND a.created_at > $3::timestamptz`,
      [actor.id, iso(started - STEP_UP_RATE_LIMIT.windowSeconds * 1000), iso(started - STEP_UP_LOCKOUT.windowSeconds * 1000)],
    );
    if ((counts?.failures ?? 0) >= STEP_UP_LOCKOUT.maxFailures) return { refused: "locked" as const };
    if ((counts?.recent ?? 0) >= STEP_UP_RATE_LIMIT.max) return { refused: "rate_limited" as const };
    const attemptId = randomUUID();
    await tx.query(
      "INSERT INTO mfa_step_up_attempts(id,organization_id,user_id,session_id,method,created_at) VALUES($1,$2,$3,$4,$5,$6::timestamptz)",
      [attemptId, actor.organizationId, actor.id, sessionId, parsed.method, iso(started)],
    );
    return { attemptId };
  });
  if ("refused" in reservation) {
    await audit(db, actor, "mfa.step_up", actor.id, { outcome: "failure", method: parsed.method, reason: reservation.refused });
    if (reservation.refused === "locked")
      throw new StepUpError(
        429,
        "Too many incorrect codes. Wait 15 minutes, or sign out and sign in again.",
        "STEP_UP_LOCKED",
        STEP_UP_LOCKOUT.windowSeconds,
      );
    throw new StepUpError(429, "Too many attempts. Wait a minute and try again.", "STEP_UP_RATE_LIMITED", STEP_UP_RATE_LIMIT.windowSeconds);
  }

  let valid: boolean;
  try {
    valid = await verify(parsed.method, parsed.code);
  } catch (error) {
    // The attempt stays recorded as a failure. The cause is not the code, so it is not reported as one.
    await audit(db, actor, "mfa.step_up", actor.id, { outcome: "failure", method: parsed.method, reason: "verification_error" });
    throw error;
  }
  if (!valid) {
    await audit(db, actor, "mfa.step_up", actor.id, { outcome: "failure", method: parsed.method, reason: "invalid_code" });
    throw new StepUpError(422, "That code is not valid. Check your authenticator app and try again.", "STEP_UP_INVALID_CODE");
  }

  const hash = parsed.method === "totp" ? codeHash(actor.id, parsed.code) : null;
  const verifiedNow = Date.now();
  const recorded = await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
    if (hash) {
      const replay = await tx.query(
        `SELECT 1 AS used FROM mfa_step_ups WHERE user_id=$1 AND code_hash=$2 AND verified_at > $3::timestamptz LIMIT 1`,
        [actor.id, hash, iso(verifiedNow - REPLAY_WINDOW_SECONDS * 1000)],
      );
      if (replay.length) return null;
    }
    const [row] = await tx.query<{ verified_at: Date | string }>(
      `INSERT INTO mfa_step_ups(id,attempt_id,organization_id,user_id,session_id,method,code_hash,verified_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) RETURNING verified_at`,
      [randomUUID(), reservation.attemptId, actor.organizationId, actor.id, sessionId, parsed.method, hash, iso(verifiedNow)],
    );
    await audit(tx, actor, "mfa.step_up", actor.id, {
      outcome: "success",
      method: parsed.method,
      windowSeconds: SECOND_FACTOR_WINDOW_SECONDS,
    });
    return row;
  });
  if (!recorded) {
    await audit(db, actor, "mfa.step_up", actor.id, { outcome: "failure", method: parsed.method, reason: "code_reused" });
    throw new StepUpError(
      422,
      "That code was already used. Wait for the next code in your authenticator app.",
      "STEP_UP_INVALID_CODE",
    );
  }
  const verifiedAt = new Date(recorded.verified_at);
  return {
    ok: true,
    method: parsed.method,
    verifiedAt: verifiedAt.toISOString(),
    sensitiveUntil: new Date(verifiedAt.getTime() + SECOND_FACTOR_WINDOW_SECONDS * 1000).toISOString(),
    windowSeconds: SECOND_FACTOR_WINDOW_SECONDS,
  };
}

// Verifies the code with the two-factor plugin, for the session named by these request headers. With a signed-in
// session the plugin only checks the code: it creates no session and sets no cookie. A backup code is consumed.
export function authenticatorVerifier(headers: Headers): StepUpVerifier {
  return async (method, code) => {
    const auth = await getAuth();
    try {
      if (method === "totp") await auth.api.verifyTOTP({ body: { code }, headers });
      else await auth.api.verifyBackupCode({ body: { code, disableSession: true }, headers });
      return true;
    } catch (error) {
      // Wrong code, no authenticator, or a backup code consumed concurrently: not verified.
      if (isAPIError(error) && [400, 401, 403, 409].includes(error.statusCode)) return false;
      throw error;
    }
  };
}
