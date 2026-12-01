// Prepares the runner for the agent: the target checkout on the run's branch, the App's git
// identity and the agent's credentials, and the skills and instructions in the home folder (never
// in the checkout). After each task, the runner pushes the run's branch from that checkout.
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Kind, SubjectRef } from "./subject.ts";
import { repoPath } from "./subject.ts";
import { findSecret } from "./secrets.ts";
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
  /** The App's full token, for the clone. */
  token: string;
  /** The agent's token, the git credential the agent works with: it only reads the repo. */
  agentToken: string;
  app: { login: string; id: number };
  checkout: string;
  home: string;
  /** The asf-demo checkout: skills, docs and the CLAUDE.md template. */
  factoryRoot: string;
};

/**
 * The branch a run works on: the PR's own, or `agent/<key>` for a ticket, as `agent/42` or
 * `agent/POR-1`. A task that looks back on
 * a closed PR works on a branch of its own, from the default branch, as the PR's may be gone.
 */
function branchFor(workspace: Workspace): string {
  const own = afterCloseOf(workspace.task)?.branchPrefix;
  if (own) return `${own}${workspace.subject.key}`;
  if (workspace.kind === "ticket") return `agent/${workspace.subject.key}`;
  if (!workspace.headRef) throw new Error(`PR #${workspace.subject.key} has no head branch`);
  return workspace.headRef;
}

/** The git config entry that sends `token` to `serverUrl`, as `[key, value]`. */
const credential = (serverUrl: string, token: string): [string, string] => [
  `http.${serverUrl}/.extraheader`,
  `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
];

/**
 * Git's environment variables for a command that uses `token` in place of the agent's: an empty
 * value first clears the credentials the global and the checkout's config give, so only this one
 * is sent.
 */
function withToken(serverUrl: string, token: string): NodeJS.ProcessEnv {
  const [key, value] = credential(serverUrl, token);
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: value,
  };
}

const cloneUrl = (serverUrl: string, subject: SubjectRef) => `${serverUrl}/${repoPath(subject.repo)}.git`;

/**
 * Gives the agent a fresh git credential, `token`, in place of the one it had: a run outlasts an
 * installation token's hour, so each task gets its own.
 */
export async function setAgentToken(home: string, serverUrl: string, token: string): Promise<void> {
  const env = { ...process.env, HOME: home };
  await exec("git", ["config", "--global", ...credential(serverUrl, token)], { cwd: home, env });
}

export async function prepare(workspace: Workspace): Promise<{ branch: string }> {
  const env = { ...process.env, HOME: workspace.home };
  // The clone and the branch's checkout use the full token: a task's own may not read the repo.
  const full = { ...env, ...withToken(workspace.serverUrl, workspace.token) };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd, env: full });
  const setGlobal = (key: string, value: string) =>
    exec("git", ["config", "--global", key, value], { cwd: workspace.home, env });

  // Global config, so the agent's own commits and fetches use the same identity and its token.
  await mkdir(workspace.home, { recursive: true });
  const { login, id } = workspace.app;
  await setGlobal("user.name", login);
  await setGlobal("user.email", `${String(id)}+${login}@users.noreply.github.com`);
  await setGlobal(...credential(workspace.serverUrl, workspace.agentToken));
  // The checkout is the runner's: an agent of its own OS user (lib/agent-user.ts) works in it too.
  await setGlobal("safe.directory", workspace.checkout);

  const url = cloneUrl(workspace.serverUrl, workspace.subject);
  // Blobless rather than shallow: the agent needs history, as implement's review against origin/main does.
  await git(workspace.home, "clone", "-q", "--filter=blob:none", url, workspace.checkout);
  await appendFile(join(workspace.checkout, ".git/info/exclude"), ".sandcastle/\n");

  const branch = branchFor(workspace);
  const remote = await git(workspace.checkout, "ls-remote", "--heads", "origin", branch);
  await git(workspace.checkout, "checkout", "-q", ...(remote.stdout.trim() ? [branch] : ["-b", branch]));

  // The same skills and instructions where each agent looks: Claude Code, then Copilot CLI.
  const skills = join(workspace.factoryRoot, ".agents/skills");
  const instructions = (
    await readFile(join(workspace.factoryRoot, "runner/action/agent-skills.md"), "utf8")
  ).replaceAll("{{FACTORY}}", workspace.factoryRoot);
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

export type Push = {
  checkout: string;
  subject: SubjectRef;
  branch: string;
  /** Where the target repo is, as in GITHUB_SERVER_URL. */
  serverUrl: string;
  /** The App's full token: the agent's can't push. */
  token: string;
  home: string;
  /** The run's secret values: a push whose commits hold one, or a token's shape, is refused. */
  secrets: readonly string[];
};

/**
 * Pushes the run's branch from the agent's checkout, when it has commits the target repo doesn't:
 * that branch only, to the target repo's URL, never forced. Returns whether it pushed. Git runs
 * with the home folder and PATH alone, without the checkout's hooks or file monitor, so the job's
 * other secrets stay out of reach of what the agent left in the checkout.
 */
export async function pushBranch(push: Push): Promise<boolean> {
  const env = { HOME: push.home, PATH: process.env.PATH, ...withToken(push.serverUrl, push.token) };
  const git = async (...args: string[]) =>
    (
      await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd: push.checkout,
        env,
        maxBuffer: 256 * 1024 * 1024,
      })
    ).stdout.trim();
  const ref = `refs/heads/${push.branch}`;
  // New: on the run's branch, and on no branch of the target repo's as the checkout last fetched it.
  const fresh = await git("rev-list", "--count", ref, "--not", "--remotes=origin");
  if (fresh === "0") return false;
  // What the push would publish: each new commit's message and the lines it adds, without the
  // diff's own `+`, so a secret over several lines reads as it was written.
  const added = (await git("log", "-p", "--format=%B", ref, "--not", "--remotes=origin"))
    .split("\n")
    .map((line) => line.replace(/^\+/, ""))
    .join("\n");
  const secret = findSecret(added, push.secrets);
  if (secret) throw new Error(`The factory refused the push of ${push.branch}: its commits hold ${secret}.`);
  await git("push", "--no-verify", "-q", cloneUrl(push.serverUrl, push.subject), `${ref}:${ref}`);
  // The next task of the run starts from what is pushed: its own push holds only its own commits.
  await git("update-ref", `refs/remotes/origin/${push.branch}`, ref);
  return true;
}

/** The commit the checkout is at. */
export async function headOf(checkout: string): Promise<string> {
  return (await exec("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
}

/**
 * Where a stopped task's work goes: beside the run's branch, `agent/<key>-wip`, never on it; for a PR
 * whose branch isn't the factory's, `agent/<PR number>-wip`.
 */
export const wipBranch = (branch: string, key: string): string =>
  branch.startsWith("agent/") ? `${branch}-wip` : `agent/${key}-wip`;

/**
 * Sets a stopped task's work aside (Q219): its commits, and a WIP commit of its uncommitted changes,
 * go to the run's `-wip` branch (wipBranch), replacing what an earlier stop left there; the checkout
 * goes back to `head`, where the task began, so no later push of the run carries them. Returns that
 * branch, or undefined when the task left no work, or its work couldn't be pushed: a push whose
 * commits hold a secret is refused, as the run's own is.
 */
export async function setAsideStoppedWork(push: Push, head: string): Promise<string | undefined> {
  const env = { HOME: push.home, PATH: process.env.PATH, ...withToken(push.serverUrl, push.token) };
  const git = async (...args: string[]) =>
    (
      await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd: push.checkout,
        env,
        maxBuffer: 256 * 1024 * 1024,
      })
    ).stdout.trim();
  const wip = wipBranch(push.branch, push.subject.key);
  try {
    await git("add", "-A");
    if (await git("status", "--porcelain")) {
      await git("commit", "-q", "--no-verify", "-m", "WIP: what the stopped task left uncommitted");
    }
    if ((await git("rev-list", "--count", `${head}..HEAD`)) === "0") return undefined;
    const added = (await git("log", "-p", "--format=%B", `${head}..HEAD`))
      .split("\n")
      .map((line) => line.replace(/^\+/, ""))
      .join("\n");
    const secret = findSecret(added, push.secrets);
    if (secret) throw new Error(`The factory refused the push of ${wip}: its commits hold ${secret}.`);
    await git(
      "push",
      "--no-verify",
      "-q",
      "--force",
      cloneUrl(push.serverUrl, push.subject),
      `HEAD:refs/heads/${wip}`,
    );
    return wip;
  } catch (error) {
    console.error("Setting the stopped task's work aside failed:", error);
    return undefined;
  } finally {
    await git("reset", "-q", "--hard", head);
    await git("clean", "-q", "-fd");
  }
}
