// Prepares the runner for the agent: the target checkout on the run's branch, the bot's git
// identity and credentials, and the skills and CLAUDE.md in ~/.claude (never in the checkout).
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Kind } from "./github.ts";

const run = promisify(execFile);

export type Workspace = {
  repo: string;
  number: number;
  kind: Kind;
  /** A PR's head branch. */
  headRef?: string;
  /** Where repos are cloned from, as in GITHUB_SERVER_URL. */
  serverUrl: string;
  token: string;
  bot: { login: string; id: number };
  checkout: string;
  home: string;
  /** The asf-demo checkout: skills, docs and the CLAUDE.md template. */
  asfRoot: string;
};

/** The branch a run works on: the PR's own, or `agent/<n>` for a ticket. */
export function branchFor(workspace: Pick<Workspace, "kind" | "number" | "headRef">): string {
  if (workspace.kind === "pr") {
    if (!workspace.headRef) throw new Error(`PR #${String(workspace.number)} has no head branch`);
    return workspace.headRef;
  }
  return `agent/${String(workspace.number)}`;
}

export async function prepare(workspace: Workspace): Promise<{ branch: string }> {
  const env = { ...process.env, HOME: workspace.home };
  const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, env });

  // Global config, so the agent's own commits and pushes use the same identity and token.
  const basic = Buffer.from(`x-access-token:${workspace.token}`).toString("base64");
  await git(workspace.home, "config", "--global", "user.name", workspace.bot.login);
  await git(
    workspace.home,
    "config",
    "--global",
    "user.email",
    `${String(workspace.bot.id)}+${workspace.bot.login}@users.noreply.github.com`,
  );
  await git(
    workspace.home,
    "config",
    "--global",
    `http.${workspace.serverUrl}/.extraheader`,
    `AUTHORIZATION: basic ${basic}`,
  );

  const url = `${workspace.serverUrl}/${workspace.repo}.git`;
  await git(workspace.home, "clone", "-q", "--filter=blob:none", url, workspace.checkout);
  await appendFile(join(workspace.checkout, ".git/info/exclude"), ".sandcastle/\n");

  const branch = branchFor(workspace);
  const remote = await git(workspace.checkout, "ls-remote", "--heads", "origin", branch);
  if (remote.stdout.trim()) {
    await git(workspace.checkout, "checkout", "-q", branch);
  } else {
    await git(workspace.checkout, "checkout", "-q", "-b", branch);
  }

  const claude = join(workspace.home, ".claude");
  await mkdir(join(claude, "skills"), { recursive: true });
  await cp(join(workspace.asfRoot, ".agents/skills"), join(claude, "skills"), {
    recursive: true,
    dereference: true,
  });
  const template = await readFile(join(workspace.asfRoot, ".github/actions/run/agent-skills.md"), "utf8");
  await writeFile(join(claude, "CLAUDE.md"), template.replaceAll("{{ASF}}", workspace.asfRoot));

  return { branch };
}
