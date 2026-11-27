// How the agent's CLI starts the run's ASF tool server: Begin writes the server's scope and an MCP
// config, which run.ts hands to Claude Code (`--mcp-config`) or Copilot CLI
// (`--additional-mcp-config`). Both read the same stdio form.
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunFiles, ToolScope } from "./scope.ts";

const SERVER = join(import.meta.dirname, "server.ts");

/** Jira's credentials, as lib/jira.ts reads them, for a target repo with a Jira ticket tracker. */
const JIRA_VARIABLES = ["JIRA_API_TOKEN", "JIRA_EMAIL", "JIRA_API_URL"];

/**
 * Writes the server's scope to `scopeFile`, and to `configFile` the MCP config that starts it as
 * `asf`, with `token`, Jira's credentials from `env`, and the run's `secrets`, which no write may
 * hold, in its environment alone.
 */
export async function writeToolServer({
  scope,
  scopeFile,
  configFile,
  token,
  factoryToken,
  secrets,
  env,
}: {
  scope: ToolScope & RunFiles;
  scopeFile: string;
  configFile: string;
  token: string;
  /** A retro's: Issues write on ASF's own repo alone, for its factory tickets. */
  factoryToken?: string;
  secrets: string[];
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  await writeFile(scopeFile, JSON.stringify(scope), { mode: 0o600 });
  const jira = Object.fromEntries(JIRA_VARIABLES.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
  const asf = {
    type: "stdio",
    command: process.execPath,
    args: [SERVER, scopeFile],
    env: {
      ...jira,
      ASF_TOOLS_TOKEN: token,
      ...(factoryToken ? { ASF_TOOLS_FACTORY_TOKEN: factoryToken } : {}),
      ASF_TOOLS_SECRETS: JSON.stringify(secrets),
    },
  };
  await writeFile(configFile, JSON.stringify({ mcpServers: { asf } }), { mode: 0o600 });
}

/**
 * The secret values the MCP config at `configFile` gave the run's tool server, its own token among
 * them, for End's scan of the push; none when there is no config.
 */
export function toolSecrets(configFile: string): string[] {
  if (!existsSync(configFile)) return [];
  // The agent could have changed the file: one End can't read leaves the token shapes to the scan.
  try {
    type Config = { mcpServers: { asf?: { env?: Record<string, string> } } };
    const env = (JSON.parse(readFileSync(configFile, "utf8")) as Config).mcpServers.asf?.env ?? {};
    const secrets = JSON.parse(env.ASF_TOOLS_SECRETS ?? "[]") as unknown;
    return [
      env.ASF_TOOLS_TOKEN ?? "",
      env.ASF_TOOLS_FACTORY_TOKEN ?? "",
      ...(Array.isArray(secrets) ? secrets.map(String) : []),
    ];
  } catch {
    return [];
  }
}
