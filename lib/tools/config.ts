// How the agent's CLI reaches the run's factory tool server (server.ts): an MCP config the runner
// writes once per run, which lib/agent.ts hands to the CLI. It holds the server's URL and the run's
// bearer, and nothing else: the tokens the tools write with stay in the runner's process.
import { writeFile } from "node:fs/promises";
import { mcpServerOf, type AgentName } from "../agent.ts";
import type { Permissions } from "../github.ts";

/**
 * The tool server's token on the target repo: Issues and Pull requests write, the CI results
 * read_checks reads, and Contents read, as GraphQL shows a commit, a review's or a PR's, only with
 * it; never Contents write, so it can't push. Only the runner's process holds it.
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

/** Writes to `file` the MCP config that names the run's tool server, at `url` with `bearer`, as `factory`. */
export async function writeMcpConfig(
  file: string,
  agent: AgentName,
  server: { url: string; bearer: string },
): Promise<void> {
  await writeFile(file, JSON.stringify({ mcpServers: { factory: mcpServerOf(agent, server) } }), {
    mode: 0o600,
  });
}
