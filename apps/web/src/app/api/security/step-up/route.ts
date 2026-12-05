import { z } from "zod";
import { currentActor } from "@/server/access";
import { MfaError } from "@/server/mfa-gate";
import { authenticatorVerifier, stepUp, StepUpError } from "@/server/mfa-step-up";
import { ApiError } from "@/server/service";
import { ConfigurationError } from "@/server/env";

export const dynamic = "force-dynamic";
// A code check plus a few small writes.
export const maxDuration = 30;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

// Step-up re-verification: an administrator re-enters an authenticator or backup code to refresh the
// sensitive-change window for this session, without signing out. The window length is unchanged.
export async function POST(request: Request) {
  const requestId = crypto.randomUUID();
  try {
    // Same-origin and JSON only, as for every other state-changing route.
    if (request.headers.get("origin") !== (process.env.BETTER_AUTH_URL || "http://localhost:3000"))
      throw new ApiError(403, "Same-origin request required");
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      throw new ApiError(415, "JSON required");
    if (Number(request.headers.get("content-length") || 0) > 4096) throw new ApiError(413, "Request too large");
    const actor = await currentActor();
    const text = await request.text();
    if (text.length > 4096) throw new ApiError(413, "Request too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "Malformed JSON");
    }
    return json(await stepUp(actor, body as { code: string }, authenticatorVerifier(request.headers)));
  } catch (error) {
    if (error instanceof StepUpError)
      return json(
        { error: error.message, code: error.code, requestId },
        error.status,
        error.retryAfterSeconds ? { "Retry-After": String(error.retryAfterSeconds) } : {},
      );
    if (error instanceof MfaError) return json({ error: error.message, code: error.code, requestId }, error.status);
    if (error instanceof ApiError) return json({ error: error.message, requestId }, error.status);
    if (error instanceof z.ZodError)
      return json({ error: "Enter the code from your authenticator app", code: "STEP_UP_INVALID_INPUT", requestId }, 422);
    if (error instanceof ConfigurationError) {
      console.error(JSON.stringify({ requestId, category: "configuration_error", settings: error.fields }));
      return json({ error: "Server configuration is incomplete.", code: "CONFIGURATION_ERROR", requestId }, 503);
    }
    // No code, session or user values are logged.
    const failure = error as { name?: unknown };
    console.error(
      JSON.stringify({
        requestId,
        category: "step_up_failed",
        errorName: typeof failure?.name === "string" ? failure.name : "unknown",
      }),
    );
    return json({ error: "Service unavailable. Try again.", requestId }, 503);
  }
}
