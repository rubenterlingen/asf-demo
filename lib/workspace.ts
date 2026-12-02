// Prepares the runner for the agent: the runner's own clone of the target repo on the run's
// branch, the agent's checkout copied from it, the App's git identity and the agent's credentials,
// and the skills and instructions in the home folder (never in the checkout); and the runner's own
// git, with no config but its own, which lib/deliver.ts pushes the agent's work with.
import { execFile, spawn } from "node:child_process";
import { appendFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runAsAgent, runnerPath, type AsAgent } from "./agent-user.ts";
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
  /** The agent's token, the git credential the agent works with: it only reads the repo. */
  agentToken: string;
  app: { login: string; id: number };
  /** The runner's own clone, which the agent can't reach: the runner pushes from it. */
  repo: string;
  /** The agent's checkout, a copy of the runner's clone. */
  checkout: string;
  home: string;
  /** The asf-demo checkout: skills, docs and the CLAUDE.md template. */
  factoryRoot: string;
  /** Where the agent sees `factoryRoot`: the same folder when it runs as the runner. */
  factoryView: string;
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

/** The runner's git's home folder, beside its clone: empty, as its config is the clone's alone. */
const gitHome = (repo: string) => join(dirname(repo), "factory-git-home");

/**
 * The environment of the runner's git, in its own clone: no global or system config, and a home of
 * its own beside the clone, so only the clone's config counts, which only the runner writes. With
 * the App's `token` as the clone's credential, which no config file holds.
 */
export function runnerGitEnv(repo: string, serverUrl: string, token: string): NodeJS.ProcessEnv {
  const [key, value] = credential(serverUrl, token);
  return {
    HOME: gitHome(repo),
    PATH: runnerPath(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: value,
  };
}

/** Git in the runner's own clone `repo`: its output, trimmed. */
export const runnerGit =
  (repo: string, serverUrl: string, token: string) =>
  async (args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<string> =>
    (
      await exec(
        "git",
        [
          "--git-dir",
          join(repo, ".git"),
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        {
          cwd: repo,
          env: { ...runnerGitEnv(repo, serverUrl, token), ...extra },
          maxBuffer: 256 * 1024 * 1024,
        },
      )
    ).stdout.trim();

export const cloneUrl = (serverUrl: string, subject: SubjectRef) =>
  `${serverUrl}/${repoPath(subject.repo)}.git`;

/**
 * Gives the agent a fresh git credential, `token`, in place of the one it had: a run outlasts an
 * installation token's hour, so each task gets its own. The agent's own git writes it, as the
 * agent's config is the agent's.
 */
export async function setAgentToken(
  as: AsAgent,
  home: string,
  serverUrl: string,
  token: string,
): Promise<void> {
  await runAsAgent(as, "git", ["config", "--global", ...credential(serverUrl, token)], home);
}

export async function prepare(workspace: Workspace): Promise<{ branch: string }> {
  const { repo, checkout, home } = workspace;
  const git = runnerGit(repo, workspace.serverUrl, workspace.token);
  const env = { ...process.env, PATH: runnerPath(), HOME: home };
  const setGlobal = (key: string, value: string) =>
    exec("git", ["config", "--global", key, value], { cwd: home, env });

  // The runner's own clone. Blobless rather than shallow: the agent needs history, as implement's
  // review against origin/main does.
  const url = cloneUrl(workspace.serverUrl, workspace.subject);
  await mkdir(dirname(repo), { recursive: true });
  await mkdir(gitHome(repo), { recursive: true });
  await exec("git", ["clone", "-q", "--filter=blob:none", url, repo], {
    cwd: dirname(repo),
    env: runnerGitEnv(repo, workspace.serverUrl, workspace.token),
  });
  const branch = branchFor(workspace);
  const remote = await git(["ls-remote", "--heads", "origin", branch]);
  await git(["--work-tree", repo, "checkout", "-q", ...(remote ? [branch] : ["-b", branch])]);
  const { login, id } = workspace.app;
  const name = login;
  const email = `${String(id)}+${login}@users.noreply.github.com`;
  await git(["config", "user.name", name]);
  await git(["config", "user.email", email]);

  // The agent's checkout: a copy of the clone, made before the agent ever ran.
  await mkdir(dirname(checkout), { recursive: true });
  // Verbatim, so a tracked relative symlink isn't resolved to the runner's absolute path.
  await cp(repo, checkout, { recursive: true, verbatimSymlinks: true });
  await appendFile(join(checkout, ".git/info/exclude"), ".sandcastle/\n");

  // Global config, so the agent's own commits and fetches use the same identity and its token.
  await mkdir(home, { recursive: true });
  await setGlobal("user.name", name);
  await setGlobal("user.email", email);
  await setGlobal(...credential(workspace.serverUrl, workspace.agentToken));
  // The checkout is the runner's: an agent of its own OS user (lib/agent-user.ts) works in it too.
  await setGlobal("safe.directory", checkout);

  await writeAgentHome(home, workspace.factoryRoot, workspace.factoryView);
  return { branch };
}

/**
 * Writes the skills and instructions where each agent looks in `home`: Claude Code's, then
 * Copilot CLI's, from `factoryRoot`, which the agent sees at `factoryView`.
 */
export async function writeAgentHome(home: string, factoryRoot: string, factoryView: string): Promise<void> {
  const skills = join(factoryRoot, ".agents/skills");
  const instructions = (
    await readFile(join(factoryRoot, "runner/action/agent-skills.md"), "utf8")
  ).replaceAll("{{FACTORY}}", factoryView);
  for (const [dir, file] of [
    [".claude", "CLAUDE.md"],
    [".copilot", "copilot-instructions.md"],
  ] as const) {
    await mkdir(join(home, dir), { recursive: true });
    await writeFile(join(home, dir, file), instructions);
  }
  for (const dir of [".claude/skills", ".agents/skills"]) {
    await cp(skills, join(home, dir), { recursive: true, dereference: true });
  }
}

/**
 * Makes `checkout`, as `as` and so its own, a git repo of its own holding `commit`'s files from the
 * runner's own clone `from.repo`, in one commit: nothing of the agent's checkout, neither its
 * uncommitted work nor its git's config, hooks and history. Stopped by `signal`.
 */
export async function snapshotCheckout(
  from: { repo: string; serverUrl: string; token: string },
  commit: string,
  as: AsAgent,
  checkout: string,
  signal: AbortSignal,
): Promise<void> {
  const cwd = dirname(checkout);
  await runAsAgent(as, "mkdir", ["-p", checkout], cwd, signal);
  const archive = spawn(
    "git",
    [
      "--git-dir",
      join(from.repo, ".git"),
      "-c",
      "core.hooksPath=/dev/null",
      "archive",
      "--format=tar",
      commit,
    ],
    {
      cwd: from.repo,
      env: runnerGitEnv(from.repo, from.serverUrl, from.token),
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const untar = as("tar", ["-x", "-C", checkout]);
  const tar = spawn(untar.file, untar.args, {
    cwd,
    env: untar.env,
    signal,
    stdio: ["pipe", "ignore", "pipe"],
  });
  archive.stdout.pipe(tar.stdin);
  const ended = (child: ReturnType<typeof spawn>, what: string) =>
    new Promise<void>((done, failed) => {
      let err = "";
      child.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString()));
      child.on("error", failed);
      child.on("close", (code) => {
        if (code === 0) done();
        else failed(new Error(`${what} failed (${String(code)}): ${err.trim()}`));
      });
    });
  await Promise.all([ended(archive, "git archive"), ended(tar, "tar")]);
  const git = (...args: string[]) => runAsAgent(as, "git", ["-C", checkout, ...args], cwd, signal);
  await git("init", "-q");
  await git("add", "-A");
  await git(
    "-c",
    `user.name=${HOST_NAME}`,
    "-c",
    `user.email=${HOST_EMAIL}`,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--no-verify",
    "--allow-empty",
    "-m",
    `The files at ${commit}`,
  );
}

/** The identity of a snapshot's one commit. */
const HOST_NAME = "factory";
const HOST_EMAIL = "factory@localhost";

/** The commit the agent's checkout is at, as the agent's git reads it. */
export async function headOf(as: AsAgent, checkout: string): Promise<string> {
  return (await runAsAgent(as, "git", ["-C", checkout, "rev-parse", "HEAD"], checkout)).trim();
}
