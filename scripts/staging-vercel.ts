/* eslint-disable @typescript-eslint/no-explicit-any -- catalog rows and the app's loosely typed service results */
// Pure planning helpers and a small REST client for the Vercel Preview configuration. The pure parts are unit
// tested against recorded sample JSON; no test calls Vercel. Values of existing entries are never read, logged
// or sent: only names, ids and targets are used.
import { STAGING_ROLE } from "./staging-lib";

export type VercelEnv = { id: string; key: string; target: string[]; type?: string; gitBranch?: string | null };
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
export const SHARED_SETTINGS = [
  "NEXT_PUBLIC_IBVS_LOCATION_RADIUS_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_ACCURACY_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_SOURCE_UNCERTAINTY_M",
  "NEXT_PUBLIC_IBVS_LOCATION_MAX_AGE_MS",
  "IBVS_GPS_PROMOTION_MAX_ACCURACY_M",
  "IBVS_REQUIRE_ADMIN_MFA",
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
    else plan.notes.push(`${key}: set for ${matches.flatMap((m) => m.target).join("+")} but NOT Preview; supply it with -PreviewSetting so Preview uses the same GPS/sign-in rules`);
  }
  return plan;
}
// A narrowing is only reported done when a re-read shows the entry still exists, still has Production, and no Preview.
export function verifyNarrowed(after: VercelEnv[], action: Extract<Action, { op: "narrow" }>) {
  const e = after.find((x) => x.id === action.id);
  return !!e && e.target.includes("production") && !e.target.includes("preview") && e.key === action.key;
}
export function sharedSettingsToCreate(existing: VercelEnv[], supplied: Record<string, string>): Desired[] {
  const out: Desired[] = [];
  for (const key of SHARED_SETTINGS) {
    const covered = existing.some((e) => e.key === key && hasPreview(e) && !previewOnly(e));
    if (covered) continue;
    const value = supplied[key] ?? (key === "IBVS_REQUIRE_SIGN_IN" ? "true" : undefined);
    if (value !== undefined) out.push({ key, value, type: "plain" });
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
export class VercelClient {
  constructor(
    private token: string,
    private projectId: string,
    private teamId?: string,
    private base = "https://api.vercel.com",
  ) {}
  private async call(method: string, path: string, body?: unknown) {
    const url = new URL(this.base + path);
    if (this.teamId) url.searchParams.set("teamId", this.teamId);
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON error body */
    }
    if (!response.ok) throw new Error(`Vercel API ${method} ${path.replace(/\/env\/[^/?]+/, "/env/<id>")} failed: HTTP ${response.status} ${json?.error?.code ?? ""} ${redact(String(json?.error?.message ?? "").slice(0, 200), [this.token])}`.trim());
    return json;
  }
  async list(): Promise<VercelEnv[]> {
    return normaliseEnvs(await this.call("GET", `/v10/projects/${encodeURIComponent(this.projectId)}/env`));
  }
  create(key: string, value: string, type: "plain" | "sensitive") {
    return this.call("POST", `/v10/projects/${encodeURIComponent(this.projectId)}/env`, { key, value, type, target: ["preview"] });
  }
  setValue(id: string, value: string) {
    return this.call("PATCH", `/v9/projects/${encodeURIComponent(this.projectId)}/env/${encodeURIComponent(id)}`, { value });
  }
  setTargets(id: string, target: string[]) {
    return this.call("PATCH", `/v9/projects/${encodeURIComponent(this.projectId)}/env/${encodeURIComponent(id)}`, { target });
  }
}
