// Delivers a task's work: the runner takes the agent's commits into its own clone as data, through a
// bundle the agent's own git writes, never through git in the agent's checkout (lib/workspace.ts);
// it scans them for the run's secrets and pushes the run's branch from there, then opens or edits
// the task's PR. A stopped task's work goes to the run's `-wip` branch instead (Q219), which a
// retro on the closed PR deletes (Q268).
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, join } from "node:path";
import { runAsAgent, type AsAgent, type Command } from "./agent-user.ts";
import { issueRef, type GitHub } from "./github.ts";
import type { Step } from "./runs.ts";
import { findSecret, masked } from "./secrets.ts";
import type { RunState } from "./state.ts";
import { repoPath, type SubjectRef } from "./subject.ts";
import { isFactoryBranch, isFactoryPr, prOf } from "./tasks.ts";
import { namingTicket, trackerConfigOf, type Trackers } from "./trackers.ts";
import { cloneUrl, runnerGit, runnerGitEnv } from "./workspace.ts";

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

/** What `pullBranch` needs: the clone, the agent's checkout, and the run's branch. */
export type Pull = Pick<Push, "repo" | "checkout" | "as" | "subject" | "branch" | "serverUrl" | "token">;

/**
 * Brings the run's branch in the runner's clone up to date with the target repo's, as
 * `git pull --ff-only` would, when the branch is there: a branch not yet pushed is skipped. The
 * agent's checkout then starts from the result. Throws when the branch can't fast-forward.
 */
export async function pullBranch(pull: Pull): Promise<void> {
  const git = runnerGit(pull.repo, pull.serverUrl, pull.token);
  const ref = `refs/heads/${pull.branch}`;
  const url = cloneUrl(pull.serverUrl, pull.subject);
  if (!(await git(["ls-remote", "--heads", url, ref]))) return;
  await git(["fetch", "-q", url, ref]);
  const [local, remote] = [await git(["rev-parse", ref]), await git(["rev-parse", "FETCH_HEAD"])];
  if (local === remote) return;
  const isAncestor = (a: string, b: string) =>
    git(["merge-base", "--is-ancestor", a, b]).then(
      () => true,
      () => false,
    );
  if (await isAncestor(remote, local)) return;
  if (!(await isAncestor(local, remote))) {
    throw new Error(
      `${pull.branch} on the target repo has diverged from the run's copy, so it can't fast-forward.`,
    );
  }
  await git(["update-ref", ref, remote]);
  await giveAgent({ ...pull, head: "", secrets: [] }, ref);
  const agentGit = (...args: string[]) =>
    runAsAgent(pull.as, "git", ["-C", pull.checkout, ...args], pull.checkout);
  await agentGit("reset", "-q", "--hard", ref);
  await git(["update-ref", `refs/remotes/origin/${pull.branch}`, ref]);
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

/**
 * Where a stopped task's work goes: beside the run's branch, `agent/<key>-wip`, never on it; for a PR
 * whose branch isn't the factory's, `agent/<PR number>-wip`.
 */
export const wipBranch = (branch: string, key: string): string =>
  isFactoryBranch(branch) ? `${branch}-wip` : `agent/${key}-wip`;

/** Where a stopped task's work went: its branch, or why it isn't on one. */
export type SetAside = { branch: string } | { why: string };

/** Why a command failed, in one short line without the run's secrets, for a reply. */
export function reasonOf(error: unknown, secrets: readonly string[]): string {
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

/** Where the run's PR delivery goes: the git host, and how to push from the checkout. */
export type Delivery = {
  gh: GitHub;
  trackers: Trackers;
  /** The App's login: a PR from the run's branch is the factory's only when the App opened it. */
  appLogin: string;
  workspace: Omit<Push, "subject" | "branch">;
};

/**
 * The PR as its ticket's tracker shows it: `#9` on GitHub, which links it there; on Jira, where
 * `#9` is plain text, a link to the PR.
 */
function prReference(subject: SubjectRef, serverUrl: string, number: number): string {
  if (trackerConfigOf(subject).kind !== "jira") return `#${String(number)}`;
  const path = `${repoPath(subject.repo)}#${String(number)}`;
  return `[${path}](${serverUrl}/${repoPath(subject.repo)}/pull/${String(number)})`;
}

/**
 * Delivers a task's work, which the agent committed but can't push: pushes the run's branch when
 * it has new commits, then, for a task with a PR, opens the PR it staged with `open_pr` or edits
 * the open one's body, and with the task's reply says which. Returns whether it pushed, and the PR.
 */
export async function deliver(
  step: Step,
  state: RunState,
  delivery: Delivery,
  tag: string,
  file: { title: string; body: string } | undefined,
): Promise<{ pushed: boolean; pr?: SubjectRef }> {
  const { gh } = delivery;
  const { repo } = step.subject;
  const pushed = await pushBranch({ ...delivery.workspace, subject: step.subject, branch: state.branch });
  const pr = prOf(step.task);
  if (!pushed || !pr) return { pushed };
  // A person's PR from the branch is theirs: the factory never writes over it (lib/tasks.ts isFactoryPr).
  const open = (await gh.pullsFrom(repo, state.branch)).find(
    (p) => p.open && isFactoryPr(p, delivery.appLogin),
  );
  let reply: string;
  let number: number;
  const serverUrl = delivery.workspace.serverUrl;
  if (open) {
    number = open.number;
    if (file) await gh.editPullBody({ repo, number }, file.body);
    reply = `I updated ${prReference(step.subject, serverUrl, number)}.`;
  } else {
    if (!file) throw new Error(`${step.task} pushed ${state.branch}, but left no PR for it.`);
    // A ticket's PR names it as its tracker links them: a Jira ticket's key starts the title.
    const pull = state.kind === "ticket" ? namingTicket(file, step.subject) : file;
    number = await gh.openPull(repo, { ...pull, head: state.branch, base: await gh.defaultBranch(repo) });
    await gh.addLabel({ repo, number }, "agent");
    reply = `I opened ${prReference(step.subject, serverUrl, number)}.`;
  }
  if (state.kind === "ticket") {
    const tracker = delivery.trackers.of(step.subject);
    const ticket = await tracker.read(step.subject);
    const body = ticket.conversation.find((entry) => entry.kind === "ticket body")?.body ?? "";
    const line = `Pull request: ${prReference(step.subject, serverUrl, number)}`;
    if (!body.split("\n").includes(line)) {
      await tracker.editBody(step.subject, `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${line}`);
    }
  }
  if (pr.reply) await delivery.trackers.of(step.subject).comment(step.subject, `${reply}\n\n${tag}`);
  return { pushed, pr: { repo, key: String(number) } };
}

/**
 * A retro on a closed PR deletes the PR's `agent/<key>-wip` branch (Q268), where a stopped task's
 * work went; one already gone is fine, and a failure only says so: the retro has done its work. A
 * ticket that ends without a PR gets no retro, so nothing deletes its branch.
 */
export async function deleteWip(ctx: { gh: GitHub }, subject: SubjectRef): Promise<void> {
  try {
    const { headRef } = await ctx.gh.pull(issueRef(subject));
    await ctx.gh.deleteBranch(subject.repo, wipBranch(headRef, subject.key));
  } catch (error) {
    console.error("Deleting the -wip branch failed:", error);
  }
}
