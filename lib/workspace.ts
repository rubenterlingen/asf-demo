// Prepares the runner for the agent: the target checkout on the run's branch, the App's git
// identity and the agent's credentials, and the skills and instructions in the home folder (never
// in the checkout). After the agent, End pushes the run's branch from that checkout.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  /** The App's full token, for the clone. */
  token: string;
  /** The agent's token (lib/tasks.ts), the git credential the agent works with. */
  agentToken: string;
  app: { login: string; id: number };
  checkout: string;
  home: string;
  /** The asf-demo checkout: skills, docs and the CLAUDE.md template. */
  asfRoot: string;
  /** Whether the target repo is a trusted target (lib/trust.ts). */
  trusted: boolean;
};

/** Where Copilot CLI reads ASF's instructions in the home folder; on an untrusted target, its prompt carries them. */
export const COPILOT_INSTRUCTIONS = ".copilot/copilot-instructions.md";

/** The checkout's skill folders, as Copilot CLI finds them there. */
const CHECKOUT_SKILLS = [".github/skills", ".agents/skills", ".claude/skills"];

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

export async function prepare(workspace: Workspace): Promise<{ branch: string }> {
  const env = { ...process.env, HOME: workspace.home };
  // The clone and the branch's checkout use the full token: a task's own may not read the repo.
  const full = { ...env, ...withToken(workspace.serverUrl, workspace.token) };
  const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd, env: full });
  const setGlobal = (key: string, value: string) =>
    exec("git", ["config", "--global", key, value], { cwd: workspace.home, env });

  // Global config, so the agent's own commits and fetches use the same identity and its token.
  const { login, id } = workspace.app;
  await setGlobal("user.name", login);
  await setGlobal("user.email", `${String(id)}+${login}@users.noreply.github.com`);
  await setGlobal(...credential(workspace.serverUrl, workspace.agentToken));

  const url = cloneUrl(workspace.serverUrl, workspace.subject);
  // Blobless rather than shallow: the agent needs history, as implement's review against origin/main does.
  await git(workspace.home, "clone", "-q", "--filter=blob:none", url, workspace.checkout);
  // .asf/ holds what the agent hands End, as the PR's title and body: never a commit's.
  await appendFile(join(workspace.checkout, ".git/info/exclude"), ".sandcastle/\n.asf/\n");

  const branch = branchFor(workspace);
  const remote = await git(workspace.checkout, "ls-remote", "--heads", "origin", branch);
  await git(workspace.checkout, "checkout", "-q", ...(remote.stdout.trim() ? [branch] : ["-b", branch]));

  // The same skills and instructions where each agent looks: Claude Code, then Copilot CLI.
  const skills = join(workspace.asfRoot, ".agents/skills");
  const read = (file: string) => readFile(join(workspace.asfRoot, "runner/action", file), "utf8");
  const instructions = [
    await read("agent-skills.md"),
    ...(workspace.trusted ? [] : [await read("untrusted-target.md")]),
  ]
    .join("\n")
    .replaceAll("{{ASF}}", workspace.asfRoot);
  for (const file of [".claude/CLAUDE.md", COPILOT_INSTRUCTIONS]) {
    await mkdir(dirname(join(workspace.home, file)), { recursive: true });
    await writeFile(join(workspace.home, file), instructions);
  }
  // Claude Code skips the checkout's skills with its instructions (lib/agent.ts); Copilot CLI by
  // this setting alone, which takes absolute paths.
  if (!workspace.trusted) {
    const ignoredSkillsLocations = CHECKOUT_SKILLS.map((dir) => join(workspace.checkout, dir));
    await writeFile(
      join(workspace.home, ".copilot/settings.json"),
      JSON.stringify({ ignoredSkillsLocations }),
    );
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
      })
    ).stdout.trim();
  const ref = `refs/heads/${push.branch}`;
  // New: on the run's branch, and on no branch of the target repo's as the checkout last fetched it.
  const fresh = await git("rev-list", "--count", ref, "--not", "--remotes=origin");
  if (fresh === "0") return false;
  await git("push", "--no-verify", "-q", cloneUrl(push.serverUrl, push.subject), `${ref}:${ref}`);
  return true;
}

/**
 * The PR the agent wrote to `.asf/pr.md` in the checkout: its first line is the title, the rest
 * the body. Undefined when there is none, or its title is empty.
 */
export async function readPrFile(checkout: string): Promise<{ title: string; body: string } | undefined> {
  const file = join(checkout, ".asf/pr.md");
  if (!existsSync(file)) return undefined;
  const [first = "", ...rest] = (await readFile(file, "utf8")).split("\n");
  const title = first.replace(/^#+\s*/, "").trim();
  return title ? { title, body: rest.join("\n").trim() } : undefined;
}
