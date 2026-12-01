// How the agent's CLI starts the run's factory tool server: Begin writes the server's scope and an MCP
// config, which run.ts hands to Claude Code (`--mcp-config`) or Copilot CLI
// (`--additional-mcp-config`). Both read the same stdio form.
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Permissions } from "../github.ts";
import type { ToolScope } from "./scope.ts";

/**
 * The tool server's token on the target repo: Issues and Pull requests write, the CI results
 * read_checks reads, and Contents read, as GraphQL shows a commit, a review's or a PR's, only with
 * it; never Contents write, so it can't push. The agent can read it in the server's environment
 * (same user, until the sandbox, #74), so it gives no more than the tools.
 */
export const TOOLS_TOKEN: Permissions = {
  issues: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
  contents: "read",
};

/** A retro's server's token on the factory's own repo: it files the factory's retro tickets, nothing more. */
export const FACTORY_TOKEN: Permissions = { issues: "write" };

const SERVER = join(import.meta.dirname, "server.ts");

/** Jira's credentials, as lib/jira.ts reads them, for a target repo with a Jira ticket tracker. */
const JIRA_VARIABLES = ["JIRA_API_TOKEN", "JIRA_EMAIL", "JIRA_API_URL"];

/**
 * Writes the server's scope to `scopeFile`, and to `configFile` the MCP config that starts it as
 * `factory`, with `token`, Jira's credentials from `env`, and the run's `secrets`, which no write may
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
  seen = (path) => path,
}: {
  scope: ToolScope;
  scopeFile: string;
  configFile: string;
  token: string;
  /** A retro's: Issues write on the factory's own repo alone, for its factory tickets. */
  factoryToken?: string;
  secrets: string[];
  env: NodeJS.ProcessEnv;
  /** Where the agent's user sees a factory file: the server's own, which its CLI starts. */
  seen?: (path: string) => string;
}): Promise<void> {
  await writeFile(scopeFile, JSON.stringify(scope), { mode: 0o600 });
  const jira = Object.fromEntries(JIRA_VARIABLES.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
  const factory = {
    type: "stdio",
    command: process.execPath,
    args: [seen(SERVER), scopeFile],
    env: {
      ...jira,
      FACTORY_TOOLS_TOKEN: token,
      ...(factoryToken ? { FACTORY_TOOLS_FACTORY_TOKEN: factoryToken } : {}),
      FACTORY_TOOLS_SECRETS: JSON.stringify(secrets),
    },
  };
  await writeFile(configFile, JSON.stringify({ mcpServers: { factory } }), { mode: 0o600 });
}

/**
 * The secret values the MCP config at `configFile` gave the run's tool server, its own token among
 * them, for End's scan of the push; none when there is no config.
 */
export function toolSecrets(configFile: string): string[] {
  if (!existsSync(configFile)) return [];
  // The agent could have changed the file: one End can't read leaves the token shapes to the scan.
  try {
    type Config = { mcpServers: { factory?: { env?: Record<string, string> } } };
    const env = (JSON.parse(readFileSync(configFile, "utf8")) as Config).mcpServers.factory?.env ?? {};
    const secrets = JSON.parse(env.FACTORY_TOOLS_SECRETS ?? "[]") as unknown;
    return [
      env.FACTORY_TOOLS_TOKEN ?? "",
      env.FACTORY_TOOLS_FACTORY_TOKEN ?? "",
      ...(Array.isArray(secrets) ? secrets.map(String) : []),
    ];
  } catch {
    return [];
  }
}
