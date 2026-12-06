// Local, protected state of the staging setup: the Preview BETTER_AUTH_SECRET and the staging role password. They are
// kept in a git-ignored, user-only file so a re-run (or a run that failed halfway) reuses the SAME values instead of
// creating new ones. The contents are never printed or logged.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateSecret } from "./staging-lib";

// Creates the file (if needed) readable by the current user only. Windows ignores chmod, so icacls is used there
// (absolute path, so a PATH entry cannot substitute another program).
export async function createRestrictedFile(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "", { flag: "a", mode: 0o600 });
  if (process.platform === "win32") {
    const user = `${process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" : ""}${process.env.USERNAME}`;
    const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
    execFileSync(icacls, [file, "/inheritance:r", "/grant:r", `${user}:(F)`], { stdio: "ignore" });
  } else await chmod(file, 0o600);
}

export type SecretState = { betterAuthSecret: string; rolePassword?: string; createdAt: string };
export const stateFile = (stateDir: string) => path.join(stateDir, "secret-state");

export async function loadState(stateDir: string): Promise<SecretState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(stateFile(stateDir), "utf8")) as SecretState;
    if (typeof parsed.betterAuthSecret === "string" && parsed.betterAuthSecret.length >= 32) return parsed;
  } catch {
    /* missing or unreadable: treated as no state */
  }
  return undefined;
}
export async function saveState(stateDir: string, state: SecretState) {
  const file = stateFile(stateDir);
  await createRestrictedFile(file);
  await writeFile(file, JSON.stringify(state), { mode: 0o600 });
}
// Returns the stored state, creating it (with a new BETTER_AUTH_SECRET) when absent. The new state is saved BEFORE it
// is used anywhere, so no later failure can lose a secret that was already used.
export async function ensureState(stateDir: string): Promise<{ state: SecretState; created: boolean }> {
  const existing = await loadState(stateDir);
  if (existing) return { state: existing, created: false };
  const state: SecretState = { betterAuthSecret: generateSecret(48), createdAt: new Date().toISOString() };
  await saveState(stateDir, state);
  return { state, created: true };
}

// Environment for child processes: an allow-list, so STAGING_ADMIN_DATABASE_URL, VERCEL_TOKEN and any production
// setting in the parent are never inherited. NODE_EXTRA_CA_CERTS is passed so TLS verification keeps working.
const CHILD_ENV_ALLOW = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS", "LANG", "TERM"];
export function childEnv(parent: Record<string, string | undefined>, extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOW) if (parent[key] !== undefined) env[key] = parent[key];
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) env[key] = value;
  return env;
}
