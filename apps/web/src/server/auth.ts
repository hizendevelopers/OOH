import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { authDatabase } from "./db";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { root } from "./db";
import { environment } from "./env";

async function secret() {
  if (process.env.BETTER_AUTH_SECRET) {
    if (process.env.BETTER_AUTH_SECRET.length < 32)
      throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
    return process.env.BETTER_AUTH_SECRET;
  }
  if (
    process.env.NODE_ENV === "production" &&
    process.env.IBVS_ALLOW_LOCAL_DB !== "true"
  )
    throw new Error("Production requires BETTER_AUTH_SECRET");
  const file = path.join(root(), ".local", "auth-secret");
  await mkdir(path.dirname(file), { recursive: true });
  try {
    return await readFile(file, "utf8");
  } catch {
    const value = randomBytes(48).toString("base64url");
    try {
      await writeFile(file, value, { flag: "wx", mode: 0o600 });
      return value;
    } catch {
      return readFile(file, "utf8");
    }
  }
}
// With a signed-in session, the plugin's verify endpoints only check a code: no lockout and no record. Once the
// authenticator is enrolled, that would let a stolen session cookie guess codes there and spend a correct one on
// the rate-limited, locked-out step-up route (/api/security/step-up). So over HTTP, those endpoints serve only
// the sign-in second step (no session yet) and finishing enrollment (authenticator not yet verified). The
// step-up route itself calls them from the server, without a request, and has its own limits.
const SESSION_CODE_PATHS = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code"]);
const inSessionCodeCheckGuard = createAuthMiddleware(async (ctx) => {
  if (!ctx.request || !SESSION_CODE_PATHS.has(ctx.path)) return;
  const session = await getSessionFromCtx(ctx);
  if (!session) return;
  const enrolled = await ctx.context.adapter.findOne<{ verified: boolean | null }>({
    model: "twoFactor",
    where: [{ field: "userId", value: session.user.id }],
  });
  if (enrolled && enrolled.verified !== false)
    throw new APIError("FORBIDDEN", { message: "Confirm your code with the step-up check while signed in." });
});
export async function createAuth(provision = false) {
  const env = environment();
  return betterAuth({
    database: await authDatabase(),
    secret: await secret(),
    baseURL: env.BETTER_AUTH_URL,
    emailAndPassword: {
      enabled: true,
      disableSignUp: !provision,
      minPasswordLength: 12,
      autoSignIn: false,
    },
    // Second factor is verified before any session is created for an enrolled account.
    plugins: [
      twoFactor({
        issuer: "IBVS",
        skipVerificationOnEnable: false,
      }),
    ],
    hooks: { before: inSessionCodeCheckGuard },
    session: { expiresIn: 60 * 60 * 12, updateAge: 60 * 30 },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 50,
      customRules: { "/sign-in/email": { window: 60, max: 8 } },
    },
    advanced: {
      useSecureCookies:
        process.env.NODE_ENV === "production" &&
        process.env.IBVS_ALLOW_LOCAL_DB !== "true",
    },
    logger: { level: "error" },
  });
}
let instance: ReturnType<typeof createAuth> | undefined;
export const getAuth = () => (instance ??= createAuth());
