// Prepares the runner for the agent: the runner's own clone of the target repo on the run's
// branch, the agent's checkout copied from it, the App's git identity and the agent's credentials,
// and the skills and instructions in the home folder (never in the checkout). After each task, the
// runner takes the agent's commits as data, never through git in the agent's checkout, whose
// config the agent can write: the agent's own git writes them to a bundle, which the runner fetches
// into its own clone, scans and pushes from there, with no config but its own.
import { execFile, spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runAsAgent, runnerPath, type AsAgent, type Command } from "./agent-user.ts";
import type { Kind, SubjectRef } from "./subject.ts";
import { repoPath } from "./subject.ts";
import { findSecret, masked } from "./secrets.ts";
import { afterCloseOf, isFactoryBranch } from "./tasks.ts";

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
function runnerGitEnv(repo: string, serverUrl: string, token: string): NodeJS.ProcessEnv {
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
const runnerGit =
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

const cloneUrl = (serverUrl: string, subject: SubjectRef) => `${serverUrl}/${repoPath(subject.repo)}.git`;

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
  await cp(repo, checkout, { recursive: true });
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

export type Push = {
  /** The runner's own clone, which it pushes from. */
  repo: string;
  /** The agent's checkout, which only `as` reads. */
  checkout: string;
  /** How the runner runs a command as the agent: the agent's git, in the agent's checkout. */
  as: AsAgent;
  /** The commit the agent's checkout was at when the task began. */
  head: string;
  subject: SubjectRef;
  branch: string;
  /** Where the target repo is, as in GITHUB_SERVER_URL. */
  serverUrl: string;
  /** The App's full token: the agent's can't push. */
  token: string;
  /** The run's secret values: a push whose commits hold one, or a token's shape, is refused. */
  secrets: readonly string[];
  /** How large the agent's bundle may grow, and how long its git may take: BUNDLE_LIMIT by default. */
  bundle?: BundleLimit;
};

export type BundleLimit = { maxBytes: number; ms: number };

/** A bundle of the agent's work: at most 500 MB, written within 10 minutes. */
const BUNDLE_LIMIT: BundleLimit = { maxBytes: 500 * 1024 * 1024, ms: 10 * 60_000 };

/**
 * Runs `command`, its output into the file `out`. Throws when it fails, or when its output grows
 * past `limit.maxBytes` or it runs longer than `limit.ms`, which kill it first.
 */
async function runInto(command: Command, out: string, limit: BundleLimit): Promise<void> {
  const child = spawn(command.file, command.args, { env: command.env, stdio: ["ignore", "pipe", "pipe"] });
  let errors = "";
  let over: string | undefined;
  const stop = (why: string) => {
    over ??= why;
    child.kill("SIGKILL");
  };
  const timer = setTimeout(() => {
    stop(`took longer than ${String(limit.ms)} ms`);
  }, limit.ms);
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limit.maxBytes) stop(`grew past ${String(limit.maxBytes)} bytes`);
  });
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  try {
    const [code] = await Promise.all([
      new Promise<number | null>((done, fail) => {
        child.on("error", fail);
        child.on("close", done);
      }),
      pipeline(child.stdout, createWriteStream(out)),
    ]);
    if (over) throw new Error(`The agent's bundle ${over}: refused.`);
    if (code !== 0)
      throw new Error(`${command.args.join(" ")} exited with ${String(code)}: ${errors.trim()}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Where a bundle's pack begins: after its header, which ends with an empty line. */
async function packOffset(bundle: string): Promise<number> {
  const file = await open(bundle);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1024 * 1024), 0, 1024 * 1024, 0);
    const end = buffer.subarray(0, bytesRead).indexOf("\n\n");
    if (end < 0) throw new Error("The agent's bundle has no header's end: refused.");
    return end + 2;
  } finally {
    await file.close();
  }
}

/**
 * Checks every object in `bundle` before the runner's clone takes it: its pack goes through the
 * runner's `git index-pack --strict`, which refuses a malformed object, as a git older than 2.47
 * doesn't check a bundle it fetches, `fetch.fsckObjects` or not.
 */
async function checkObjects(push: Push, bundle: string): Promise<void> {
  const child = spawn(
    "git",
    ["--git-dir", join(push.repo, ".git"), "index-pack", "--strict", "--stdin", "--fix-thin"],
    {
      cwd: push.repo,
      env: runnerGitEnv(push.repo, push.serverUrl, push.token),
      stdio: ["pipe", "ignore", "pipe"],
    },
  );
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const [code] = await Promise.all([
    new Promise<number | null>((done, fail) => {
      child.on("error", fail);
      child.on("close", done);
    }),
    pipeline(createReadStream(bundle, { start: await packOffset(bundle) }), child.stdin),
  ]);
  if (code !== 0) throw new Error(`The agent's bundle holds a malformed object: refused. ${errors.trim()}`);
}

/**
 * Brings the agent's `ref` into the runner's clone on top of `base`, its commits as the agent made
 * them: the agent's own git writes them to a bundle, which the runner's git fetches as data, never
 * reading the agent's config. Commits that don't descend from `base`, as after a rebase, become one
 * commit of their files on it, with their messages. The new tip, or undefined when its files are
 * `base`'s.
 */
async function takeAgentWork(push: Push, ref: string, base: string): Promise<string | undefined> {
  const git = runnerGit(push.repo, push.serverUrl, push.token);
  const agentGit = (...args: string[]) =>
    runAsAgent(push.as, "git", ["-C", push.checkout, ...args], push.checkout);
  const tip = (await agentGit("rev-parse", "--verify", `${ref}^{commit}`)).trim();
  // No commit since the task began, or since the run's branch.
  if (tip === base || tip === push.head) return undefined;
  // What the runner's clone has: where the task began, and the run's branch, when the agent has it.
  const has = async (commit: string) =>
    agentGit("cat-file", "-e", `${commit}^{commit}`).then(
      () => true,
      () => false,
    );
  const known = [push.head, ...((await has(base)) && base !== push.head ? [base] : [])];
  const scratch = await mkdtemp(`${push.repo}-work-`);
  try {
    const bundle = join(scratch, "work.bundle");
    // The agent's git writes the bundle to its output, which the runner keeps in its own folder.
    await runInto(
      push.as("git", ["-C", push.checkout, "bundle", "create", "-q", "-", ref, ...known.map((c) => `^${c}`)]),
      bundle,
      push.bundle ?? BUNDLE_LIMIT,
    );
    await checkObjects(push, bundle);
    // Every object fetched is checked, as checkObjects did: a git that checks a bundle's checks it again.
    await git([
      "-c",
      "fetch.fsckObjects=true",
      "fetch",
      "-q",
      "--no-tags",
      "--no-write-fetch-head",
      bundle,
      `+${ref}:refs/factory/work`,
    ]);
    const fetched = await git(["rev-parse", "--verify", "refs/factory/work^{commit}"]);
    await git(["update-ref", "-d", "refs/factory/work"]);
    if ((await git(["rev-parse", `${fetched}^{tree}`])) === (await git(["rev-parse", `${base}^{tree}`])))
      return undefined;
    const descends = await git(["merge-base", "--is-ancestor", base, fetched]).then(
      () => true,
      () => false,
    );
    if (descends) return fetched;
    const said = await git(["log", "--reverse", "--format=%B", fetched, "--not", base]);
    return await git([
      "commit-tree",
      `${fetched}^{tree}`,
      "-p",
      base,
      "-m",
      said.trim() || "The agent's work",
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What `from..to` in the runner's clone would publish, refused when it holds one of the run's secrets. */
async function scan(push: Push, range: readonly string[], target: string): Promise<void> {
  const git = runnerGit(push.repo, push.serverUrl, push.token);
  // Each new commit's message and the lines it adds, without the diff's own `+`, so a secret over
  // several lines reads as it was written.
  const added = (await git(["log", "-p", "--no-textconv", "--no-ext-diff", "--format=%B", ...range]))
    .split("\n")
    .map((line) => line.replace(/^\+/, ""))
    .join("\n");
  const secret = findSecret(added, push.secrets);
  if (secret) throw new Error(`The factory refused the push of ${target}: its commits hold ${secret}.`);
}

/**
 * Gives the agent's checkout `commit`, the run's branch as pushed: its branch and its view of the
 * target's branch move to it, through a bundle the agent's git fetches, so the next task starts
 * from what is pushed. The files are the same: the checkout's files don't change.
 */
async function giveAgent(push: Push, ref: string): Promise<void> {
  const git = runnerGit(push.repo, push.serverUrl, push.token);
  const bundle = join(dirname(push.checkout), "factory-push.bundle");
  try {
    // What the agent's checkout lacks: the commits on no branch of the target's as the clone knew them.
    await git(["bundle", "create", "-q", bundle, ref, "--not", "--remotes=origin"]);
    const agentGit = (...args: string[]) =>
      runAsAgent(push.as, "git", ["-C", push.checkout, ...args], push.checkout);
    await agentGit("fetch", "-q", bundle, `+${ref}:refs/remotes/origin/${push.branch}`);
    await agentGit("update-ref", ref, `refs/remotes/origin/${push.branch}`);
  } catch (error) {
    console.error("Giving the agent's checkout the pushed branch failed:", error);
  } finally {
    await rm(bundle, { force: true });
  }
}

/**
 * Pushes the run's branch with the agent's work on it, when it has commits the target repo doesn't:
 * the files of the agent's branch, committed in the runner's own clone; that branch only, to the
 * target repo's URL, never forced. Returns whether it pushed.
 */
export async function pushBranch(push: Push): Promise<boolean> {
  const git = runnerGit(push.repo, push.serverUrl, push.token);
  const ref = `refs/heads/${push.branch}`;
  const base = await git(["rev-parse", ref]);
  const commit = await takeAgentWork(push, ref, base);
  if (commit) await git(["update-ref", ref, commit]);
  // New: on the run's branch, and on no branch of the target repo's as the clone last fetched it.
  const fresh = await git(["rev-list", "--count", ref, "--not", "--remotes=origin"]);
  if (fresh === "0") return false;
  await scan(push, [ref, "--not", "--remotes=origin"], push.branch);
  await git(["push", "--no-verify", "-q", cloneUrl(push.serverUrl, push.subject), `${ref}:${ref}`]);
  await giveAgent(push, ref);
  // The next task of the run starts from what is pushed: its own push holds only its own commits.
  await git(["update-ref", `refs/remotes/origin/${push.branch}`, ref]);
  return true;
}

/** The commit the agent's checkout is at, as the agent's git reads it. */
export async function headOf(as: AsAgent, checkout: string): Promise<string> {
  return (await runAsAgent(as, "git", ["-C", checkout, "rev-parse", "HEAD"], checkout)).trim();
}

/**
 * Where a stopped task's work goes: beside the run's branch, `agent/<key>-wip`, never on it; for a PR
 * whose branch isn't the factory's, `agent/<PR number>-wip`.
 */
export const wipBranch = (branch: string, key: string): string =>
  isFactoryBranch(branch) ? `${branch}-wip` : `agent/${key}-wip`;

/** Where a stopped task's work went: its branch, or why it isn't on one. */
export type SetAside = { branch: string } | { why: string };

/** Why a command failed, in one short line without the run's secrets, for a reply. */
function reasonOf(error: unknown, secrets: readonly string[]): string {
  const { stderr, message } = error as { stderr?: unknown; message?: unknown };
  const said = typeof stderr === "string" && stderr.trim() ? stderr : String(message ?? error);
  const line = said.trim().split("\n").filter(Boolean).at(-1) ?? "it failed";
  return masked(line.replace(/^(error|fatal): /, ""), secrets).slice(0, 200);
}

/**
 * Sets a stopped task's work aside (Q219): its commits, and a WIP commit of its uncommitted changes,
 * which the agent's own git makes, go to the run's `-wip` branch (wipBranch) as one commit of their
 * files on the run's branch, replacing what an earlier stop left there. A push that fails is tried
 * once more; one that still fails, or that holds a secret, leaves the commit on that branch in the
 * runner's own clone, and says why. The agent's checkout goes back to `push.head`, where the task
 * began, through the agent's own git, so no later push of the run carries the work: when it can't,
 * this throws. Undefined when the task left no work.
 */
export async function setAsideStoppedWork(push: Push): Promise<SetAside | undefined> {
  const git = runnerGit(push.repo, push.serverUrl, push.token);
  const agentGit = (...args: string[]) =>
    runAsAgent(push.as, "git", ["-C", push.checkout, ...args], push.checkout);
  const wip = wipBranch(push.branch, push.subject.key);
  let outcome: SetAside | undefined;
  try {
    outcome = await saveStoppedWork(push, git, agentGit, wip);
  } catch (error) {
    console.error("Setting the stopped task's work aside failed:", error);
    outcome = { why: reasonOf(error, push.secrets) };
  }
  await agentGit("reset", "-q", "--hard", push.head);
  await agentGit("clean", "-q", "-fd");
  return outcome;
}

async function saveStoppedWork(
  push: Push,
  git: ReturnType<typeof runnerGit>,
  agentGit: (...args: string[]) => Promise<string>,
  wip: string,
): Promise<SetAside | undefined> {
  await agentGit("add", "-A");
  if ((await agentGit("status", "--porcelain")).trim()) {
    await agentGit("commit", "-q", "--no-verify", "-m", "WIP: what the stopped task left uncommitted");
  }
  const base = await git(["rev-parse", `refs/heads/${push.branch}`]);
  const commit = await takeAgentWork(push, "HEAD", base);
  if (!commit) return undefined;
  // Kept in the runner's clone first: a push that fails loses nothing the job still holds.
  await git(["update-ref", `refs/heads/${wip}`, commit]);
  try {
    await scan(push, [`${base}..${commit}`], wip);
  } catch (error) {
    return { why: `${reasonOf(error, push.secrets)}; it stays on the runner until the job ends` };
  }
  const url = cloneUrl(push.serverUrl, push.subject);
  const send = () => git(["push", "--no-verify", "-q", "--force", url, `${commit}:refs/heads/${wip}`]);
  try {
    await send().catch(send);
    return { branch: wip };
  } catch (error) {
    console.error(`Pushing ${wip} failed:`, error);
    return { why: `${reasonOf(error, push.secrets)}; it stays on the runner until the job ends` };
  }
}
