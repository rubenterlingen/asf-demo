// Prepares the runner for the agent: the target checkout on the run's branch, the App's git
// identity and credentials, and the skills and instructions in the home folder (never in the checkout).
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Kind, SubjectRef } from "./subject.ts";
import { repoPath } from "./subject.ts";
import { afterCloseOf } from "./tasks.ts";

const exec = promisify(execFile);

export type Workspace = {
  task: string;
  subject: SubjectRef;
  kind: Kind;
  /** A PR's head branch. */
  headRef: string | undefined;
  /** Where repos are cloned from, as in GITHUB_SERVER_URL. */
  serverUrl: string;
  token: string;
  app: { login: string; id: number };
  checkout: string;
  home: string;
  /** The asf-demo checkout: skills, docs and the CLAUDE.md template. */
  asfRoot: string;
};

/**
 * The branch a run works on: the PR's own, or `agent/<n>` for a ticket. A task that looks back on
 * a closed PR works on a branch of its own, from the default branch, as the PR's may be gone.
 */
function branchFor(workspace: Workspace): string {
  const own = afterCloseOf(workspace.task)?.branchPrefix;
  if (own) return `${own}${String(workspace.subject.number)}`;
  if (workspace.kind === "ticket") return `agent/${String(workspace.subject.number)}`;
  if (!workspace.headRef) throw new Error(`PR #${String(workspace.subject.number)} has no head branch`);
  return workspace.headRef;
}

export async function prepare(workspace: Workspace): Promise<{ branch: string }> {
  const env = { ...process.env, HOME: workspace.home };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd, env });
  const setGlobal = (key: string, value: string) => git(workspace.home, "config", "--global", key, value);

  // Global config, so the agent's own commits and pushes use the same identity and token.
  const { login, id } = workspace.app;
  const basic = Buffer.from(`x-access-token:${workspace.token}`).toString("base64");
  await setGlobal("user.name", login);
  await setGlobal("user.email", `${String(id)}+${login}@users.noreply.github.com`);
  await setGlobal(`http.${workspace.serverUrl}/.extraheader`, `AUTHORIZATION: basic ${basic}`);

  const url = `${workspace.serverUrl}/${repoPath(workspace.subject.repo)}.git`;
  // Blobless rather than shallow: the agent needs history, as implement's review against origin/main does.
  await git(workspace.home, "clone", "-q", "--filter=blob:none", url, workspace.checkout);
  await appendFile(join(workspace.checkout, ".git/info/exclude"), ".sandcastle/\n");

  const branch = branchFor(workspace);
  const remote = await git(workspace.checkout, "ls-remote", "--heads", "origin", branch);
  await git(workspace.checkout, "checkout", "-q", ...(remote.stdout.trim() ? [branch] : ["-b", branch]));

  // The same skills and instructions where each agent looks: Claude Code, then Copilot CLI.
  const skills = join(workspace.asfRoot, ".agents/skills");
  const instructions = (
    await readFile(join(workspace.asfRoot, "runner/action/agent-skills.md"), "utf8")
  ).replaceAll("{{ASF}}", workspace.asfRoot);
  for (const [dir, file] of [
    [".claude", "CLAUDE.md"],
    [".copilot", "copilot-instructions.md"],
  ] as const) {
    await mkdir(join(workspace.home, dir), { recursive: true });
    await writeFile(join(workspace.home, dir, file), instructions);
  }
  for (const dir of [".claude/skills", ".agents/skills"]) {
    await cp(skills, join(workspace.home, dir), { recursive: true, dereference: true });
  }

  return { branch };
}
