/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows and the app's loosely typed service results */
// Pure planning helpers and a small REST client for the Vercel Preview configuration. The pure parts are unit
// tested against recorded sample JSON; no test calls Vercel. Values of existing entries are never read, logged
// or sent: only names, ids and targets are used.
import { STAGING_ROLE } from "./staging-lib";

export type VercelEnv = { id: string; key: string; target: string[]; type?: string; gitBranch?: string | null; value?: string };
export type Desired = { key: string; value: string; type: "plain" | "sensitive" };
export type Action =
  | { op: "narrow"; id: string; key: string; from: string[]; to: string[]; reason: string }
  | { op: "update"; id: string; key: string; type: string }
  | { op: "create"; key: string; type: "plain" | "sensitive" }
  | { op: "skip"; key: string; reason: string };
export type Plan = { actions: Action[]; blockers: string[]; manualEdits: string[]; notes: string[] };

const asTargets = (t: unknown): string[] => (Array.isArray(t) ? t.map(String) : t ? [String(t)] : []);
export function normaliseEnvs(raw: unknown): VercelEnv[] {
  const list = Array.isArray(raw) ? raw : ((raw as { envs?: unknown[] })?.envs ?? []);
  return (list as Record<string, unknown>[]).map((e) => ({
    id: String(e.id),
    key: String(e.key),
    target: asTargets(e.target),
    type: typeof e.type === "string" ? e.type : undefined,
    gitBranch: (e.gitBranch as string | null | undefined) ?? null,
    // Only plain entries have a readable value; sensitive and encrypted values are never returned or kept.
    value: e.type === "plain" && typeof e.value === "string" ? e.value : undefined,
  }));
}
const previewOnly = (e: VercelEnv) => e.target.length === 1 && e.target[0] === "preview" && !e.gitBranch;
const hasPreview = (e: VercelEnv) => e.target.includes("preview");
const without = (targets: string[], t: string) => targets.filter((x) => x !== t);

// Keys that must never reach Preview: the staging database must not be able to touch production storage or a
// local database. (IBVS_EVIDENCE_* would point Preview at production evidence storage.)
export const forbiddenInPreview = (key: string) =>
  key === "IBVS_ALLOW_LOCAL_DB" || key === "DATABASE_MIGRATION_URL" || key.startsWith("IBVS_EVIDENCE_");

// Settings that define the GPS rules or sign-in: they must reach Preview with production's values.
// (IBVS_REQUIRE_ADMIN_MFA is deliberately absent: no code on this head reads it.)
export const SHARED_SETTINGS = [
  "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_ACCURACY_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_SOURCE_UNCERTAINTY_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS",
  "IBVS_GPS_PROMOTION_MAX_ACCURACY_M",
  "IBVS_REQUIRE_SIGN_IN",
] as const;

// Decides what to do. It never deletes, never touches an entry without a Preview target, and narrows an
// overlapping entry (removes "preview" from its targets, keeping the rest) only when allowNarrow is set.
export function planVercelEnv(existing: VercelEnv[], desired: Desired[], options: { allowNarrow: boolean }): Plan {
  const plan: Plan = { actions: [], blockers: [], manualEdits: [], notes: [] };
  const narrowed = new Set<string>();
  const narrow = (e: VercelEnv, reason: string) => {
    if (narrowed.has(e.id)) return;
    narrowed.add(e.id);
    if (e.gitBranch || previewOnly(e)) {
      plan.blockers.push(`${e.key}: entry is ${e.gitBranch ? "branch-specific" : "Preview-only"} and not created by this tool; review it in the Vercel dashboard`);
      return;
    }
    const to = without(e.target, "preview");
    if (!to.includes("production")) {
      plan.blockers.push(`${e.key}: shared entry has no Production target after removing Preview; review it in the dashboard`);
      return;
    }
    if (options.allowNarrow) plan.actions.push({ op: "narrow", id: e.id, key: e.key, from: e.target, to, reason });
    else {
      plan.blockers.push(`${e.key}: scoped ${e.target.join("+")}; it would shadow or duplicate the Preview-only entry`);
      plan.manualEdits.push(`Edit "${e.key}" in Vercel > Settings > Environment Variables: untick Preview and keep ${to.join(" + ")} (do not change its value), or re-run with -AllowEditProductionScopedEntries.`);
    }
  };
  for (const d of desired) {
    const matches = existing.filter((e) => e.key === d.key);
    for (const e of matches.filter((m) => hasPreview(m) && !previewOnly(m))) narrow(e, `overlaps the Preview-only ${d.key}`);
  }
  // Settings that must be absent from Preview.
  for (const e of existing.filter((x) => forbiddenInPreview(x.key) && hasPreview(x) && !desired.some((d) => d.key === x.key))) narrow(e, "must not be available to Preview");
  // After narrowing: update the Preview-only entry we own, or create it.
  for (const d of desired) {
    const own = existing.find((e) => e.key === d.key && previewOnly(e));
    if (own) plan.actions.push({ op: "update", id: own.id, key: d.key, type: own.type ?? d.type });
    else plan.actions.push({ op: "create", key: d.key, type: d.type });
  }
  // Order: narrowing first, so a Preview-only entry never coexists with an overlapping shared one.
  plan.actions.sort((a, b) => Number(b.op === "narrow") - Number(a.op === "narrow"));
  // Settings that should be inherited from production: report coverage by name and targets only.
  for (const key of SHARED_SETTINGS) {
    const matches = existing.filter((e) => e.key === key);
    if (!matches.length) plan.notes.push(`${key}: not set anywhere (code default applies)`);
    else if (matches.some(hasPreview)) plan.notes.push(`${key}: inherited by Preview (value not read)`);
    else plan.notes.push(`${key}: set for ${matches.flatMap((m) => m.target).join("+")} but NOT Preview; supply it with -PreviewSettingKeys/-PreviewSettingValues so Preview uses the same GPS/sign-in rules`);
  }
  return plan;
}
// A narrowing is only reported done when a re-read shows the entry still exists, still has Production, and no Preview.
export function verifyNarrowed(after: VercelEnv[], action: Extract<Action, { op: "narrow" }>) {
  const e = after.find((x) => x.id === action.id);
  return !!e && e.target.includes("production") && !e.target.includes("preview") && e.key === action.key;
}
export type SharedResult = { desired: Desired[]; blockers: string[]; warnings: string[] };
export const GPS_KEYS = SHARED_SETTINGS.filter((k) => k !== "IBVS_REQUIRE_SIGN_IN");
// Fail-closed handling of the GPS and sign-in rules. Preview must end up with the same rules as production:
//  - an entry that Preview inherits (shared target) is accepted; a supplied value that differs from a readable one is a blocker;
//  - an entry scoped away from Preview is copied to a Preview-only entry when its value is readable (plain type), else the owner
//    must supply the value; a supplied value that differs from a readable production value is a blocker;
//  - -AllowDifferentGpsSettings turns the difference blockers into loud warnings.
export function sharedSettingsPlan(existing: VercelEnv[], supplied: Record<string, string>, options: { allowDifferent: boolean }): SharedResult {
  const out: SharedResult = { desired: [], blockers: [], warnings: [] };
  const differ = (key: string, why: string) => {
    if (options.allowDifferent) out.warnings.push(`${key}: ${why}; allowed by -AllowDifferentGpsSettings (Preview will NOT match production)`);
    else out.blockers.push(`${key}: ${why}; use the same value as production or pass -AllowDifferentGpsSettings`);
  };
  for (const key of SHARED_SETTINGS) {
    const entries = existing.filter((e) => e.key === key);
    const inherited = entries.filter((e) => hasPreview(e) && !previewOnly(e));
    const own = entries.find(previewOnly);
    const production = entries.filter((e) => e.target.includes("production") && !hasPreview(e));
    const given = supplied[key];
    const readable = [...inherited, ...production].find((e) => e.value !== undefined)?.value;
    if (given !== undefined && readable !== undefined && given !== readable) differ(key, "the supplied value differs from production's readable value");
    if (inherited.length) {
      if (key === "IBVS_REQUIRE_SIGN_IN" && readable !== undefined && readable !== "true") out.blockers.push(`${key}: production value is not true; Preview must require sign-in`);
      continue;
    }
    if (own) {
      // An existing Preview-only entry must not be looser than production (or than true for sign-in): a stale value left
      // by an earlier run is caught here, whether or not production's value is readable.
      const expected = readable ?? (key === "IBVS_REQUIRE_SIGN_IN" ? "true" : undefined);
      if (given !== undefined) out.desired.push({ key, value: given, type: "plain" });
      else if (own.value !== undefined && expected !== undefined && own.value !== expected) differ(key, `the existing Preview-only entry (${own.value}) differs from ${readable !== undefined ? "production's readable value" : "the required value true"} (${expected})`);
      continue;
    }
    if (given !== undefined) {
      out.desired.push({ key, value: given, type: "plain" });
      continue;
    }
    if (key === "IBVS_REQUIRE_SIGN_IN") {
      out.desired.push({ key, value: "true", type: "plain" });
      continue;
    }
    if (production.length) {
      const entry = production.find((e) => e.value !== undefined);
      if (entry?.value !== undefined) out.desired.push({ key, value: entry.value, type: "plain" });
      else out.blockers.push(`${key}: exists for ${production.flatMap((e) => e.target).join("+")} but is not readable (sensitive) and not inherited by Preview; supply the same value with -PreviewSettingKeys/-PreviewSettingValues`);
    }
  }
  return out;
}
export function parsePreviewSettings(keys: string[] = [], values: string[] = [], combined = ""): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (k: string, v: string) => {
    if (!(SHARED_SETTINGS as readonly string[]).includes(k)) throw new Error(`Unknown preview setting "${k}". Allowed: ${SHARED_SETTINGS.join(", ")}`);
    out[k] = v;
  };
  if (keys.length !== values.length) throw new Error("-PreviewSettingKeys and -PreviewSettingValues must have the same number of items");
  keys.forEach((k, i) => add(k.trim(), values[i]));
  for (const pair of combined.split(";").map((x) => x.trim()).filter(Boolean)) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`Invalid preview setting "${pair}" (use KEY=VALUE)`);
    add(pair.slice(0, at).trim(), pair.slice(at + 1));
  }
  return out;
}

// ---- Strings --------------------------------------------------------------------------------------------
// The staging role's pooled connection string, built in memory. Supabase poolers name the user <role>.<project-ref>,
// so the project ref of the admin user is carried over. Nothing but host, port and database is taken from the admin URL.
export function stagingUserFor(adminUser: string) {
  const dot = adminUser.indexOf(".");
  return dot > 0 ? `${STAGING_ROLE}${adminUser.slice(dot)}` : STAGING_ROLE;
}
// On the Supabase pooler the SESSION pooler (port 5432) is the default: it honours startup options and role-level
// settings like a direct connection. Transaction mode (6543) is opt-in through the port argument.
export function buildStagingUrl(adminUrl: string, password: string, port?: string) {
  const u = new URL(adminUrl);
  const user = stagingUserFor(decodeURIComponent(u.username));
  const database = u.pathname.replace(/^\//, "") || "postgres";
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${u.hostname}:${port ?? (u.hostname.endsWith(".pooler.supabase.com") ? "5432" : u.port || "5432")}/${database}`;
}
export function maskHost(host: string) {
  const labels = host.split(".");
  if (labels.length <= 2) return "****";
  const keep = labels.slice(-3).join(".");
  return `****.${labels.length > 3 && labels.at(-3) === "pooler" ? keep : labels.slice(-2).join(".")}`;
}
export function describeTarget(adminUrl: string) {
  const u = new URL(adminUrl);
  return { host: maskHost(u.hostname), database: u.pathname.replace(/^\//, "") || "postgres", port: u.port || "5432" };
}
export function redact(text: string, secrets: string[]) {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("****").split(encodeURIComponent(s)).join("****");
  return out.replace(/postgres(ql)?:\/\/\S+/gi, "postgresql://****").replace(/Bearer\s+\S+/gi, "Bearer ****");
}
export function validatePreviewOrigin(origin: string) {
  const u = new URL(origin);
  if (u.protocol !== "https:" || u.origin !== origin) throw new Error("Preview origin must be an https origin with no path or trailing slash");
  if (/-[a-z0-9]{9}-[a-z0-9-]+\.vercel\.app$/i.test(u.hostname) && !u.hostname.includes("-git-"))
    throw new Error("That looks like a per-deployment URL; use a stable alias (a branch alias such as <project>-git-<branch>-<team>.vercel.app, or a custom domain)");
  return origin;
}

// ---- REST client ----------------------------------------------------------------------------------------
export interface VercelLike {
  names(): Promise<{ project: string; team: string }>;
  list(): Promise<VercelEnv[]>;
  upsertPreview(key: string, value: string, type: "plain" | "sensitive"): Promise<"created" | "updated">;
  setTargets(id: string, target: string[]): Promise<unknown>;
}
export class VercelClient implements VercelLike {
  constructor(
    private token: string,
    private projectId: string,
    private teamId?: string,
    private base = "https://api.vercel.com",
    private doFetch: typeof fetch = fetch,
    private timeoutMs = 20000,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}
  private async call(method: string, path: string, body?: unknown, attempt = 0, withTeam = true): Promise<any> {
    const url = new URL(this.base + path);
    if (this.teamId && withTeam) url.searchParams.set("teamId", this.teamId);
    const response = await this.doFetch(url, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status === 429 && attempt < 3) {
      const wait = Math.min(Math.max(Number(response.headers.get("retry-after")) || 1, 0), 30);
      await this.sleep(wait * 1000);
      return this.call(method, path, body, attempt + 1, withTeam);
    }
    const text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON error body */
    }
    if (!response.ok) {
      const error: Error & { status?: number } = new Error(`Vercel API ${method} ${path.replace(/\/env\/[^/?]+/, "/env/<id>")} failed: HTTP ${response.status} ${json?.error?.code ?? ""} ${redact(String(json?.error?.message ?? "").slice(0, 200), [this.token])}`.trim());
      error.status = response.status;
      throw error;
    }
    return json;
  }
  // Read-only checks, in order, each reported on its own so a 401/403 says WHICH layer refused: the token itself, the team, or the project.
  // Nothing here writes, and no message contains the token.
  async names() {
    const step = async <T>(what: string, hint: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 401 || status === 403 || status === 404) {
          const wrapped: Error & { status?: number } = new Error(`${(error as Error).message}\n  Check "${what}" failed. ${hint}`);
          wrapped.status = status;
          throw wrapped;
        }
        throw error;
      }
    };
    // 1. The token alone (no team parameter): only a rejected token (401) stops here.
    try {
      await this.call("GET", "/v2/user", undefined, 0, false);
    } catch (error) {
      if ((error as { status?: number }).status === 401) {
        throw new Error("Vercel rejected the API token (HTTP 401): it is invalid, expired or revoked. Create a new token at Vercel > Account Settings > Tokens and enter it when asked (a VERCEL_TOKEN already set in your shell is ignored unless you pass -UseExistingVercelToken).");
      }
    }
    // 2. The team, with the teamId parameter.
    let team = "(personal account)";
    if (this.teamId) {
      // A token limited to one project (least privilege) cannot read the team record: that is accepted, the team id still
      // scopes every request, and the project check below is what proves access. Any other refusal still stops the run.
      try {
        const t = await this.call("GET", `/v2/teams/${encodeURIComponent(this.teamId)}`);
        team = String(t?.name ?? this.teamId);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status !== 403) throw error;
        team = `${this.teamId} (name not readable with this project-scoped token)`;
      }
    }
    // 3. The project, with the same teamId parameter.
    const project = await step("project access", `The project id or name may be wrong, it may belong to another team, or the token's scope may not include this project (create the token with scope Hizen, or the ooh project). Use the id (prj_...) or exact name from the project's Settings > General.`, () =>
      this.call("GET", `/v9/projects/${encodeURIComponent(this.projectId)}`),
    );
    return { project: String(project?.name ?? this.projectId), team };
  }
  // Fails when the API reports another page: a partial list could hide an overlapping production entry.
  async list(): Promise<VercelEnv[]> {
    const json = await this.call("GET", `/v10/projects/${encodeURIComponent(this.projectId)}/env`);
    if (json?.pagination?.next) throw new Error("Vercel returned a paginated environment list; refusing to continue on a partial view");
    return normaliseEnvs(json);
  }
  // Re-lists right before the write, so a concurrent dashboard edit is seen; a 409 on create re-lists and updates instead.
  async upsertPreview(key: string, value: string, type: "plain" | "sensitive") {
    const patch = async (e: VercelEnv) => {
      // Secrets are forced to the sensitive type, including an existing plain Preview entry.
      await this.call("PATCH", `/v9/projects/${encodeURIComponent(this.projectId)}/env/${encodeURIComponent(e.id)}`, type === "sensitive" ? { value, type } : { value });
    };
    const current = async () => (await this.list()).find((e) => e.key === key && previewOnly(e));
    const found = await current();
    if (found) {
      await patch(found);
      return "updated" as const;
    }
    try {
      await this.call("POST", `/v10/projects/${encodeURIComponent(this.projectId)}/env`, { key, value, type, target: ["preview"] });
      return "created" as const;
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error;
      const again = await current();
      if (!again) throw new Error(`${key}: Vercel reports a conflicting entry that is not a Preview-only entry; resolve it in the dashboard`);
      await patch(again);
      return "updated" as const;
    }
  }
  setTargets(id: string, target: string[]) {
    return this.call("PATCH", `/v9/projects/${encodeURIComponent(this.projectId)}/env/${encodeURIComponent(id)}`, { target });
  }
}
