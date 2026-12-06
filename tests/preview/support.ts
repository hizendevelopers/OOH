import { createHmac } from "node:crypto";
import { expect, type Page } from "@playwright/test";

// Credentials are read from the environment only and are never logged. A spec that needs one skips when absent.
export const creds = {
  adminEmail: process.env.IBVS_PREVIEW_ADMIN_EMAIL,
  adminPassword: process.env.IBVS_PREVIEW_ADMIN_PASSWORD,
  adminTotpSecret: process.env.IBVS_PREVIEW_ADMIN_TOTP_SECRET,
  workerEmail: process.env.IBVS_PREVIEW_WORKER_EMAIL,
  workerPassword: process.env.IBVS_PREVIEW_WORKER_PASSWORD,
};
export const origin = () => {
  const value = process.env.IBVS_PREVIEW_ORIGIN;
  if (!value) throw new Error("IBVS_PREVIEW_ORIGIN is set only by tests/preview/preview.config.ts after the guard passes");
  return value;
};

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
  return Buffer.from(out);
}
// RFC 6238 (SHA-1, 6 digits, 30 s), the authenticator defaults.
export function totpAt(secret: string, timeMs = Date.now()) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(Math.floor(timeMs / 30000)));
  const d = createHmac("sha1", base32Decode(secret)).update(buffer).digest();
  const o = d[d.length - 1]! & 0x0f;
  const code = ((d[o]! & 0x7f) << 24) | (d[o + 1]! << 16) | (d[o + 2]! << 8) | d[o + 3]!;
  return String(code % 1_000_000).padStart(6, "0");
}

// Same labels as tests/e2e/admin-login.ts. Honours the sign-in rate limiter instead of working around it.
export async function signIn(page: Page, email: string, password: string, totpSecret?: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const response = page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email"));
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  expect((await response).status(), "sign-in accepted on the preview origin").toBeLessThan(400);
  if (totpSecret) {
    await page.getByLabel("Authenticator code").fill(totpAt(totpSecret));
    await page.getByRole("button", { name: "Verify and sign in", exact: true }).click();
  }
}
