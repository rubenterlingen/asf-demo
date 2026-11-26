// How the agent's CLI starts the run's ASF tool server: Begin writes the server's scope and an MCP
// config, which run.ts hands to Claude Code (`--mcp-config`) or Copilot CLI
// (`--additional-mcp-config`). Both read the same stdio form.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Permissions } from "../github.ts";
import type { ToolScope } from "./scope.ts";

/**
 * The tool server's token on the target repo: Issues and Pull requests write, and the CI results
 * read_checks reads; never Contents write, so it can't push. The agent can read it in the
 * server's environment (same user, until the sandbox, #74), so it gives no more than the tools.
 */
export const TOOLS_TOKEN: Permissions = {
  issues: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};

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
  secrets,
  env,
}: {
  scope: ToolScope;
  scopeFile: string;
  configFile: string;
  token: string;
  secrets: string[];
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  await writeFile(scopeFile, JSON.stringify(scope), { mode: 0o600 });
  const jira = Object.fromEntries(JIRA_VARIABLES.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
  const asf = {
    type: "stdio",
    command: process.execPath,
    args: [SERVER, scopeFile],
    env: { ...jira, ASF_TOOLS_TOKEN: token, ASF_TOOLS_SECRETS: JSON.stringify(secrets) },
  };
  await writeFile(configFile, JSON.stringify({ mcpServers: { asf } }), { mode: 0o600 });
}
