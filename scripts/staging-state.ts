// Local, protected state of the staging setup: the Preview BETTER_AUTH_SECRET and the staging role password. They are
// kept in a git-ignored, user-only file so a re-run (or a run that failed halfway) reuses the SAME values instead of
// creating new ones. The contents are never printed or logged.
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateSecret } from "./staging-lib";

// Restricts an existing file to the current user. Windows ignores chmod, so icacls is used there (absolute path, so a
// PATH entry cannot substitute another program). Throws when the restriction cannot be applied.
async function restrictToCurrentUser(file: string) {
  if (process.platform === "win32") {
    const user = `${process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" : ""}${process.env.USERNAME}`;
    const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
    execFileSync(icacls, [file, "/inheritance:r", "/grant:r", `${user}:(F)`], { stdio: "ignore" });
  } else await chmod(file, 0o600);
}

// Creates the file (if needed) readable by the current user only.
export async function createRestrictedFile(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "", { flag: "a", mode: 0o600 });
  await restrictToCurrentUser(file);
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
  await cleanupStaleTemps(stateDir);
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
// Best-effort secure removal of a regular file: overwrite with zeros, flush, unlink. Never reads or prints the content and never
// follows a symbolic link (anything that is not a plain file is left untouched). Returns whether the file was removed.
export async function secureRemove(file: string): Promise<boolean> {
  let before;
  try {
    before = await lstat(file);
  } catch {
    return false;
  }
  if (!before.isFile()) return false;
  if (before.nlink > 1) {
    // A hard link may point at the real state file: never overwrite its content, only drop this name.
    try {
      await unlink(file);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const fh = await open(file, "r+");
    try {
      const now = await fh.stat();
      // Still the same file we inspected (guards a swap between lstat and open); only then is it overwritten.
      if (now.isFile() && now.dev === before.dev && now.ino === before.ino && now.size > 0) {
        const zeros = Buffer.alloc(Math.min(now.size, 1 << 20));
        for (let written = 0; written < now.size; written += zeros.length) await fh.write(zeros, 0, Math.min(zeros.length, now.size - written), written);
        await fh.sync();
      }
    } finally {
      await fh.close();
    }
  } catch {
    /* best effort: still try to delete */
  }
  try {
    await unlink(file);
    return true;
  } catch {
    return false;
  }
}

const STALE_TEMP = /^secret-state\.(\d+)\.tmp$/;
const pidRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
// Removes leftovers of an interrupted saveState (secret-state.<pid>.tmp in the state directory, exact name only) whose process
// is no longer running or which are older than maxAgeMs. A recent file of a live process is left alone. Never throws, never
// prints, never reads contents. Returns how many files were removed.
export async function cleanupStaleTemps(stateDir: string, options: { now?: number; maxAgeMs?: number; isAlive?: (pid: number) => boolean } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? 5 * 60 * 1000;
  const alive = options.isAlive ?? pidRunning;
  let names: string[];
  try {
    names = await readdir(stateDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const m = STALE_TEMP.exec(name);
    if (!m) continue;
    const file = path.join(stateDir, name);
    try {
      const st = await lstat(file);
      if (!st.isFile()) continue;
      if (alive(Number(m[1])) && now - st.mtimeMs <= maxAge) continue;
      if (await secureRemove(file)) removed++;
    } catch {
      /* ignore: cleanup is best effort */
    }
  }
  return removed;
}

// Written to a temporary file and renamed over the target, so an interruption never leaves a truncated state file. The temp is
// created exclusively (wx, never an existing file or link), restricted to the current user BEFORE any secret is written (if that
// fails nothing is written), flushed to disk before the rename, and removed on any error.
export async function saveState(stateDir: string, state: SecretState) {
  const file = stateFile(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  await mkdir(stateDir, { recursive: true });
  await secureRemove(temp); // a leftover with our own pid from an earlier crash
  const fh = await open(temp, "wx", 0o600);
  try {
    try {
      await restrictToCurrentUser(temp);
    } catch {
      throw new Error("Could not restrict the permissions of the temporary state file to the current user; refusing to write the secret state. Nothing was saved.");
    }
    await fh.writeFile(JSON.stringify(state));
    await fh.sync();
    await fh.close();
    await rename(temp, file);
  } catch (error) {
    await fh.close().catch(() => {});
    await secureRemove(temp);
    throw error;
  }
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
