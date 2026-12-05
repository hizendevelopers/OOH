import { ApiError } from "./service";
import type { Actor } from "@ibvs/domain";

// Server-side second-factor gate for administrators. Fails closed: anything missing, inconsistent or
// unverifiable is refused. Nothing here reads a client-supplied flag or claim.

// Sensitive actions need a second-factor sign-in this recent.
export const SECOND_FACTOR_WINDOW_SECONDS = 15 * 60;
const CLOCK_SKEW_MS = 60 * 1000;

// Facts the server derives from the database and the authenticated session for each request.
export type SecondFactorState =
  | {
      // The account has an enrolled, verified authenticator, and the session it belongs to.
      enrolled: boolean;
      // When the authenticator was verified (set by the database trigger in migration 012).
      verifiedAt: number | null;
      // When the authenticated session was created. A session created by a password alone, before
      // enrollment, is older than verifiedAt and is refused.
      sessionCreatedAt: number | null;
      // The authenticated session's id (not its token). Step-up records are bound to it.
      sessionId?: string;
      // The newest step-up re-verification recorded by the server for this user and this session
      // (migration 020). Absent when there is none. It can only extend the sensitive window, never the session.
      stepUpAt?: number;
    }
  // Only the local development workspace without sign-in. Never produced in production.
  | { localOpen: true };

// operatorCli is set only by the operator scripts in scripts/ (they need direct database access and run from an
// operator's machine). Web requests never build an actor with it, so it cannot be set from a request.
export type ServerActor = Actor & { secondFactor?: SecondFactorState; operatorCli?: true };

export type AccessPurpose =
  // Enrollment and account status only. Reachable before enrollment.
  | "setup"
  // Reading administrator data.
  | "ordinary"
  // Changing data, promoting positions or approving decisions.
  | "sensitive";

export type MfaCode =
  | "MFA_SETUP_REQUIRED"
  | "MFA_REAUTH_REQUIRED"
  | "MFA_STATE_MISSING"
  | "ORGANIZATION_MISSING"
  | "ROLE_FORBIDDEN";

// Machine-readable hint sent with a refusal that the administrator can clear by re-entering an authenticator code
// (POST /api/security/step-up) without signing out. Only the expired sensitive window qualifies: every other
// refusal needs a full sign-in or enrollment.
export const STEP_UP_REQUIRED = "mfa_step_up_required" as const;

export class MfaError extends ApiError {
  constructor(
    status: number,
    message: string,
    public readonly code: MfaCode,
    public readonly stepUp = false,
  ) {
    super(status, message);
  }
}

// The response body for a second-factor refusal, the same on every API route: the message, the machine-readable
// code, the step-up hint when re-entering a code clears it, and the request id when the route has one.
export function mfaErrorBody(error: MfaError, requestId?: string) {
  return {
    error: error.message,
    code: error.code,
    ...(error.stepUp ? { action: STEP_UP_REQUIRED } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; status: number; code: MfaCode; message: string; stepUp?: true };

export function evaluateAccess(
  actor: ServerActor,
  purpose: AccessPurpose,
  options: { now?: number; production?: boolean } = {},
): AccessDecision {
  const now = options.now ?? Date.now();
  // Hosted production is the default. The local-only exception cannot be used there.
  const production = options.production ?? (process.env.NODE_ENV === "production" && process.env.IBVS_ALLOW_LOCAL_DB !== "true");
  const deny = (status: number, code: MfaCode, message: string): AccessDecision => ({ allowed: false, status, code, message });
  if (!actor.id || !actor.organizationId)
    return deny(403, "ORGANIZATION_MISSING", "Organization authorization could not be verified. Sign in again.");
  // The operator command line has direct database access, so it is not a web session. It is audited by the script.
  if (actor.operatorCli === true && actor.role === "admin") return { allowed: true };
  // Workers are not subject to administrator second-factor rules; their role and scope are checked where the data is read.
  if (actor.role !== "admin") return { allowed: true };
  const state = actor.secondFactor;
  if (!state)
    return deny(403, "MFA_STATE_MISSING", "Security state could not be verified. Sign in again.");
  if ("localOpen" in state) {
    if (production) return deny(403, "MFA_STATE_MISSING", "Security state could not be verified. Sign in again.");
    return { allowed: true };
  }
  if (purpose === "setup") return { allowed: true };
  if (!state.enrolled)
    return deny(403, "MFA_SETUP_REQUIRED", "Set up two-factor authentication in Security settings before continuing.");
  if (state.verifiedAt === null || state.sessionCreatedAt === null)
    return deny(403, "MFA_REAUTH_REQUIRED", "Sign in again with your authenticator code.");
  if (!Number.isFinite(state.verifiedAt) || !Number.isFinite(state.sessionCreatedAt))
    return deny(403, "MFA_REAUTH_REQUIRED", "Sign in again with your authenticator code.");
  if (state.sessionCreatedAt > now + CLOCK_SKEW_MS)
    return deny(403, "MFA_REAUTH_REQUIRED", "Sign in again with your authenticator code.");
  // The session must have been created after the authenticator was verified, so it went through the second factor.
  if (state.sessionCreatedAt < state.verifiedAt)
    return deny(403, "MFA_REAUTH_REQUIRED", "Sign in again with your authenticator code.");
  if (purpose === "sensitive" && now - lastSecondFactorAt(state.verifiedAt, state.sessionCreatedAt, state.stepUpAt, now) > SECOND_FACTOR_WINDOW_SECONDS * 1000)
    return {
      allowed: false,
      status: 403,
      code: "MFA_REAUTH_REQUIRED",
      message: "Sign in again with your authenticator code to make this change.",
      // The session itself is still valid, so a fresh authenticator code (step-up) clears this refusal.
      stepUp: true,
    };
  return { allowed: true };
}

// The most recent server-verified second factor for this session: the sign-in itself, or a later step-up.
// A step-up only counts when it is a valid time, not in the future, and not older than the authenticator's
// verification (a step-up made with a replaced authenticator is ignored). Anything else is ignored, which can
// only shorten the window, so the gate still fails closed.
function lastSecondFactorAt(verifiedAt: number, sessionCreatedAt: number, stepUp: number | undefined, now: number) {
  if (
    typeof stepUp === "number" &&
    Number.isFinite(stepUp) &&
    stepUp <= now + CLOCK_SKEW_MS &&
    stepUp >= verifiedAt &&
    stepUp >= sessionCreatedAt
  )
    return stepUp;
  return sessionCreatedAt;
}

// Throws an MfaError (403) unless the request is authorized for this purpose.
export function requireAccess(actor: ServerActor, purpose: AccessPurpose, options: { now?: number; production?: boolean } = {}) {
  const decision = evaluateAccess(actor, purpose, options);
  if (!decision.allowed) throw new MfaError(decision.status, decision.message, decision.code, decision.stepUp === true);
}

// Route policy for administrators: reads need an enrolled, verified session; any change needs a recent one.
export function purposeForMethod(method: string): AccessPurpose {
  return method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD" ? "ordinary" : "sensitive";
}
