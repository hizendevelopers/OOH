// A3: stale secret-state.<pid>.tmp handling. Nothing contacts a hosted service; temp directories only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, link, readdir, rm, symlink, utimes, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupStaleTemps, ensureState, loadState, saveState, secureRemove, stateFile } from "../scripts/staging-state";

const SECRET = "TOPSECRET-" + "s".repeat(48);
const dirs: string[] = [];
const tmpDir = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), "stg-state-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});
const deadPid = () => {
  // A pid that belonged to a process that has already exited.
  const r = spawnSync(process.execPath, ["-e", ""]);
  return r.pid!;
};
const old = async (file: string, ms = 10 * 60 * 1000) => {
  const t = new Date(Date.now() - ms);
  await utimes(file, t, t);
};

describe("A3: stale temporary state files", () => {
  it("a crash that left a tmp (dead pid) is cleaned, zeroed first, on the next load; the real state is untouched", async () => {
    const dir = await tmpDir();
    await saveState(dir, { betterAuthSecret: "k".repeat(48), createdAt: "t" });
    const stale = path.join(dir, `secret-state.${deadPid()}.tmp`);
    await writeFile(stale, JSON.stringify({ betterAuthSecret: SECRET }));
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s: unknown) => (out.push(String(s)), true));
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    expect((await loadState(dir))?.betterAuthSecret).toBe("k".repeat(48));
    expect(existsSync(stale)).toBe(false);
    expect(out.join("")).not.toContain("TOPSECRET");
    // secureRemove overwrites before unlinking: a hard link to the same data sees zeros afterwards.
    const f = path.join(dir, "x.bin");
    const hard = path.join(dir, "x.hard");
    await writeFile(f, SECRET);
    await link(f, hard);
    expect(await secureRemove(f)).toBe(true);
    expect(existsSync(f)).toBe(false);
    const left = await readFile(hard);
    expect(left.length).toBe(SECRET.length);
    expect(left.every((b) => b === 0)).toBe(true);
  });

  it("ensureState (first run) also cleans a stale tmp", async () => {
    const dir = await tmpDir();
    const stale = path.join(dir, `secret-state.${deadPid()}.tmp`);
    await writeFile(stale, "x");
    const { created } = await ensureState(dir);
    expect(created).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  it("a fresh tmp of a live pid is not deleted; an old one is; names that do not match exactly are ignored", async () => {
    const dir = await tmpDir();
    const live = path.join(dir, `secret-state.${process.pid}.tmp`);
    const others = ["secret-state.abc.tmp", "secret-state.123.tmp.bak", "secret-state.1.tmp.x", "other.123.tmp", "secret-state"].map((n) => path.join(dir, n));
    await writeFile(live, "x");
    for (const o of others) await writeFile(o, "x");
    expect(await cleanupStaleTemps(dir)).toBe(0);
    expect(existsSync(live)).toBe(true);
    await old(live);
    expect(await cleanupStaleTemps(dir)).toBe(1);
    expect(existsSync(live)).toBe(false);
    for (const o of others) expect(existsSync(o)).toBe(true);
    // A dead pid goes even when brand new.
    const fresh = path.join(dir, `secret-state.${deadPid()}.tmp`);
    await writeFile(fresh, "x");
    expect(await cleanupStaleTemps(dir)).toBe(1);
    // Injected liveness (the child could be a reused pid): live and fresh stays.
    const p3 = path.join(dir, "secret-state.4242.tmp");
    await writeFile(p3, "x");
    expect(await cleanupStaleTemps(dir, { isAlive: () => true })).toBe(0);
    expect(await cleanupStaleTemps(dir, { isAlive: () => false })).toBe(1);
  });

  it("a symlink tmp is not followed and not touched", async () => {
    const dir = await tmpDir();
    const target = path.join(dir, "victim.txt");
    await writeFile(target, "precious");
    const link = path.join(dir, `secret-state.${deadPid()}.tmp`);
    try {
      await symlink(target, link);
    } catch {
      return; // symlinks need a privilege on some Windows setups; nothing to test there
    }
    expect(await cleanupStaleTemps(dir)).toBe(0);
    expect(await readFile(target, "utf8")).toBe("precious");
    expect(await secureRemove(link)).toBe(false);
    expect(await readFile(target, "utf8")).toBe("precious");
    // saveState never writes through a planted link with our own pid either.
    const mine = path.join(dir, `secret-state.${process.pid}.tmp`);
    try {
      await symlink(target, mine);
      await saveState(dir, { betterAuthSecret: SECRET, createdAt: "t" });
      expect(await readFile(target, "utf8")).toBe("precious");
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("TOPSECRET");
    }
  });

  it("saveState leaves no tmp on success or on failure, and a failure message never contains the secret", async () => {
    const dir = await tmpDir();
    await saveState(dir, { betterAuthSecret: SECRET, createdAt: "t" });
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(JSON.parse(await readFile(stateFile(dir), "utf8")).betterAuthSecret).toBe(SECRET);
    // Failure at rename: the target is a directory.
    const dir2 = await tmpDir();
    await mkdir(stateFile(dir2));
    let message = "";
    try {
      await saveState(dir2, { betterAuthSecret: SECRET, createdAt: "t" });
    } catch (error) {
      message = String((error as Error).message) + String((error as Error).stack);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("TOPSECRET");
    expect((await readdir(dir2)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses to write the secret at all when the permission restriction fails", async () => {
    const dir = await tmpDir();
    const cp = await import("node:child_process");
    const real = process.platform;
    if (real === "win32") {
      const orig = process.env.SystemRoot;
      process.env.SystemRoot = path.join(dir, "no-such-root"); // icacls.exe cannot be found, so the call fails
      try {
        await expect(saveState(dir, { betterAuthSecret: SECRET, createdAt: "t" })).rejects.toThrow(/refusing to write the secret state/);
      } finally {
        process.env.SystemRoot = orig;
      }
    } else {
      const fs = await import("node:fs/promises");
      vi.spyOn(fs, "chmod").mockRejectedValue(new Error("EPERM"));
      await expect(saveState(dir, { betterAuthSecret: SECRET, createdAt: "t" })).rejects.toThrow(/refusing to write the secret state/);
    }
    void cp;
    expect(await readdir(dir)).toEqual([]);
  });

  it("the state file and temp are readable by the current user only", async () => {
    const dir = await tmpDir();
    await saveState(dir, { betterAuthSecret: SECRET, createdAt: "t" });
    const file = stateFile(dir);
    if (process.platform === "win32") {
      const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      const acl = execFileSync(icacls, [file], { encoding: "utf8" });
      const user = (process.env.USERNAME ?? "").toLowerCase();
      const lines = acl.split(/\r?\n/).filter((l) => l.includes(":(")).map((l) => l.toLowerCase());
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(l).toContain(user);
      expect(acl).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/i);
    } else {
      const { statSync } = await import("node:fs");
      expect(statSync(file).mode & 0o077).toBe(0);
    }
  });
});
