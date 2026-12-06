// Connection helpers for the staging kit. Connection strings come from environment variables the owner sets in
// their own shell; they are never printed, logged or written to a file.
import { Client, type ClientConfig } from "pg";
import type { Conn } from "./staging-lib";

export const isSupabaseHost = (host: string) => host.endsWith(".supabase.co") || host.endsWith(".pooler.supabase.com");

// Mirrors apps/web/src/server/database-options.ts: verified TLS on Supabase; any other sslmode is refused.
export const isLocalHost = (host: string) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || host.endsWith(".localhost");

// Hosts other than localhost always use TLS with certificate verification; plain connections are refused.
export function clientConfig(connectionString: string, applicationName: string): ClientConfig {
  const url = new URL(connectionString);
  const supabase = isSupabaseHost(url.hostname);
  if (!supabase && !isLocalHost(url.hostname)) {
    const mode = url.searchParams.get("sslmode");
    if (mode === "disable" || mode === "allow" || mode === "prefer" || url.searchParams.get("ssl") === "false") throw new Error("TLS is required for any host other than localhost (sslmode=disable/allow/prefer is refused)");
    url.searchParams.delete("sslmode");
    url.searchParams.delete("ssl");
    return { connectionString: url.toString(), application_name: applicationName, connectionTimeoutMillis: 15000, statement_timeout: 120000, ssl: { rejectUnauthorized: true } };
  }
  if (supabase) {
    if (url.searchParams.has("sslmode") && url.searchParams.get("sslmode") !== "verify-full") url.searchParams.delete("sslmode");
    url.searchParams.delete("ssl");
  }
  return {
    connectionString: url.toString(),
    application_name: applicationName,
    connectionTimeoutMillis: 15000,
    statement_timeout: 120000,
    ...(supabase ? { ssl: { rejectUnauthorized: true } } : {}),
  };
}
export const toConn = (client: Client): Conn => ({
  query: async (sql, params) => ({ rows: (await client.query(sql, params as unknown[] | undefined)).rows }),
  exec: async (sql) => {
    await client.query(sql);
  },
});
export async function connect(connectionString: string, applicationName: string) {
  const client = new Client(clientConfig(connectionString, applicationName));
  await client.connect();
  return { client, conn: toConn(client) };
}
// Error text that is safe to print: no connection string, password or token survives.
export function safeMessage(error: unknown, secrets: string[] = []) {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret && secret.length >= 6) text = text.split(secret).join("****");
  return text.replace(/postgres(ql)?:\/\/\S+/gi, "postgresql://****").replace(/Bearer\s+\S+/gi, "Bearer ****");
}
