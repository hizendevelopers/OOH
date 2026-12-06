// Refusal logic for every preview-validation tool. Nothing in tests/preview or scripts/preview-smoke.ts may
// send a request until `assertPreviewTarget` has accepted the target. Pure functions: no network, and no env
// reads except through the explicit `env` argument. No value that could be a credential is ever echoed.

export const CONFIRM_FLAG = "--i-confirm-isolated-preview";

export class PreviewRefusal extends Error {
  constructor(public readonly reasons: string[]) {
    super(`Refusing to run: ${reasons.join("; ")}`);
    this.name = "PreviewRefusal";
  }
}

export type PreviewArgs = { baseUrl?: string; allowHosts: string[]; denyHosts: string[]; confirmed: boolean };

// Accepts `--base-url <url>`, `--allow-host <host>` (repeatable or comma separated), `--deny-host <host>`
// (repeatable) and the confirmation flag. `--flag=value` is accepted too. Unknown flags are ignored here.
export function parsePreviewArgs(argv: string[]): PreviewArgs {
  const out: PreviewArgs = { allowHosts: [], denyHosts: [], confirmed: false };
  const list = (v: string) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf("=");
    const flag = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    const inline = eq === -1 ? undefined : argv[i].slice(eq + 1);
    const value = () => (inline !== undefined ? inline : (argv[++i] ?? ""));
    if (flag === "--base-url") out.baseUrl = value();
    else if (flag === "--allow-host") out.allowHosts.push(...list(value()));
    else if (flag === "--deny-host") out.denyHosts.push(...list(value()));
    else if (flag === CONFIRM_FLAG && inline === undefined) out.confirmed = true;
  }
  return out;
}

// Returns every reason the target must be refused (empty = acceptable). The allow-list is exact host matching:
// no wildcards, so "*.vercel.app" can never admit an arbitrary deployment. A host named in --deny-host or in
// IBVS_PRODUCTION_HOSTS (comma separated) is vetoed even when it is also on the allow-list.
export function previewRefusals(args: PreviewArgs, env: Record<string, string | undefined> = {}): string[] {
  const reasons: string[] = [];
  if (!args.confirmed) reasons.push(`${CONFIRM_FLAG} was not given`);
  if (!args.baseUrl) reasons.push("--base-url is required");
  if (!args.allowHosts.length) reasons.push("--allow-host is required (explicit allow-list)");
  if (args.allowHosts.some((h) => /[*?]/.test(h))) reasons.push("wildcards are not allowed in --allow-host");
  let url: URL | undefined;
  if (args.baseUrl) {
    try {
      url = new URL(args.baseUrl);
    } catch {
      reasons.push("--base-url is not a valid URL");
    }
  }
  if (url) {
    if (url.protocol !== "https:") reasons.push("only https targets are allowed");
    if (url.username || url.password) reasons.push("credentials in the URL are not allowed");
    if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash)
      reasons.push("--base-url must be an origin only (no path, query or fragment)");
    const host = url.hostname.toLowerCase();
    if (/^[\d.]+$/.test(host) || host.includes(":")) reasons.push("IP-address targets are not allowed");
    if (host === "localhost" || host.endsWith(".localhost")) reasons.push("local targets belong to tests/e2e, not preview");
    if (args.allowHosts.length && !args.allowHosts.includes(host)) reasons.push("target host is not on the --allow-host list");
    const denied = new Set([
      ...args.denyHosts,
      ...(env.IBVS_PRODUCTION_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    ]);
    if (denied.has(host)) reasons.push("target host is a declared production host");
  }
  return reasons;
}

export function assertPreviewTarget(args: PreviewArgs, env: Record<string, string | undefined> = {}): URL {
  const reasons = previewRefusals(args, env);
  if (reasons.length) throw new PreviewRefusal(reasons);
  return new URL(args.baseUrl!);
}

// Credentials come only from the environment and are never printed. `redact` is for any message that might
// include a header or body.
export function redact(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;
  for (const key of Object.keys(env)) {
    const secret = env[key];
    if (/PASSWORD|SECRET|TOKEN|TOTP|KEY/i.test(key) && secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out;
}
