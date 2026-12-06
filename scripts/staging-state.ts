// Local, protected state of the staging setup: the Preview BETTER_AUTH_SECRET and the staging role password. They are
// kept in a git-ignored, user-only file so a re-run (or a run that failed halfway) reuses the SAME values instead of
// creating new ones. The contents are never printed or logged.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

export class StateCorruptError extends Error {
  constructor() {
    super("The protected local state file .local/staging/secret-state exists but is unreadable or invalid. Refusing to continue: a new secret would break enrolled authenticators and the Preview password. Restore the file from a backup, or (only if you accept that) move it aside and re-run with -AcceptSecretRotation. Nothing was changed.");
  }
}
// Missing file: undefined. Present but unreadable, not JSON, or lacking a valid secret: StateCorruptError (never the content).
export async function loadState(stateDir: string): Promise<SecretState | undefined> {
  let text: string;
  try {
    text = await readFile(stateFile(stateDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new StateCorruptError();
  }
  try {
    const parsed = JSON.parse(text) as SecretState;
    if (typeof parsed.betterAuthSecret === "string" && parsed.betterAuthSecret.length >= 32 && (parsed.rolePassword === undefined || typeof parsed.rolePassword === "string")) return parsed;
  } catch {
    /* falls through */
  }
  throw new StateCorruptError();
}
// Written to a temporary file (same restricted ACL) and renamed over the target, so an interruption never leaves a
// truncated state file.
export async function saveState(stateDir: string, state: SecretState) {
  const file = stateFile(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  await createRestrictedFile(temp);
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
  await rename(temp, file);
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
