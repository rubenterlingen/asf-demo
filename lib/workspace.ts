// Prepares the runner for the agent: the target checkout on the run's branch, the App's git
// identity and credentials, and the skills and CLAUDE.md in ~/.claude (never in the checkout).
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Kind, SubjectRef } from "./subject.ts";
import { repoPath } from "./subject.ts";

const exec = promisify(execFile);

export type Workspace = {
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

/** The branch a run works on: the PR's own, or `agent/<n>` for a ticket. */
function branchFor(workspace: Workspace): string {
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
  await git(workspace.home, "clone", "-q", "--filter=blob:none", url, workspace.checkout);
  await appendFile(join(workspace.checkout, ".git/info/exclude"), ".sandcastle/\n");

  const branch = branchFor(workspace);
  const remote = await git(workspace.checkout, "ls-remote", "--heads", "origin", branch);
  await git(workspace.checkout, "checkout", "-q", ...(remote.stdout.trim() ? [branch] : ["-b", branch]));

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
