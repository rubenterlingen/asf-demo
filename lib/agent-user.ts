// The agent's own OS user (Q200, Q228): on a runner, the agent's CLI runs as a user of its own,
// without sudo rights, so it can't read the runner's environment and its tokens. The runner keeps
// its own user: it shares the checkout and the agent's files with the agent's user through ACLs,
// and after each task ends every process of that user, a stopped agent that didn't exit among them.
// The workflow creates the user (.github/workflows/factory.yml); without one, as in a local run,
// the agent runs as the runner does. Linux only: sudo, setfacl and pkill.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** The OS user the agent runs as, by its name. */
export type AgentUser = { name: string };

/** The agent's own user, as FACTORY_AGENT_USER names it; none runs the agent as the runner. */
export function agentUserFrom(env: NodeJS.ProcessEnv): AgentUser | undefined {
  const name = env.FACTORY_AGENT_USER?.trim();
  return name ? { name } : undefined;
}

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * How a shell command runs as `user`: through sudo, whose env_reset leaves the runner's environment
 * behind, with only the variables in `keep` beside `home` and the runner's PATH.
 */
export const asAgentUser =
  (user: AgentUser, home: string) =>
  (command: string, keep: readonly string[]): string =>
    [
      "sudo -n -u",
      user.name,
      ...(keep.length ? [`--preserve-env=${keep.join(",")}`] : []),
      "-- env",
      `HOME=${quote(home)}`,
      `PATH=${quote(process.env.PATH ?? "")}`,
      command,
    ].join(" ");

/**
 * Shares `paths` with `user`, read and write, and what is later made in their folders with both
 * users: a default ACL on each folder. Each path must exist, and be the runner's.
 */
export async function shareWithAgentUser(user: AgentUser, paths: readonly string[]): Promise<void> {
  const self = userInfo().username;
  for (const path of paths) {
    const folder = statSync(path).isDirectory();
    const entries = [`u:${user.name}:rwX`, ...(folder ? [`d:u:${user.name}:rwX`, `d:u:${self}:rwX`] : [])];
    await exec("setfacl", [...(folder ? ["-R"] : []), "-m", entries.join(","), path]);
  }
}

/** Ends every process of `user`: what the agent left running, and an agent that didn't stop. */
export async function stopAgentUser(user: AgentUser): Promise<void> {
  try {
    await exec("sudo", ["-n", "pkill", "-KILL", "-u", user.name]);
  } catch (error) {
    // pkill exits with 1 when nothing matched.
    if ((error as { code?: unknown }).code !== 1) throw error;
  }
}
