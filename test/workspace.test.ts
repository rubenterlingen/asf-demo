// The runner takes the agent's commits through a bundle its own git writes (lib/workspace.ts): a
// bundle that grows past its limit, or takes too long, is refused, and the runner's git checks
// every object it fetches from one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { randomBytes } from "node:crypto";
import { asAgent, type AsAgent } from "../lib/agent-user.ts";
import { prepare } from "../lib/workspace.ts";
import { pullBranch, pushBranch, type Push } from "../lib/deliver.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-workspace-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();

/** A target repo with one commit on `agent/7`, the runner's clone of it and the agent's checkout. */
function setUp(): Push {
  const origin = join(dir, "git", "owner", "name.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const repo = join(dir, "repo");
  git(dir, "init", "-q", "-b", "agent/7", repo);
  writeFileSync(join(repo, "README.md"), "Hi");
  git(repo, "add", "README.md");
  git(repo, "commit", "-qm", "Initial commit");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "agent/7");
  git(repo, "fetch", "-q", "origin");
  const checkout = join(dir, "checkout");
  git(dir, "clone", "-q", "-b", "agent/7", origin, checkout);
  const home = join(dir, "home");
  mkdirSync(home);
  return {
    repo,
    checkout,
    as: asAgent(undefined, home),
    head: git(checkout, "rev-parse", "HEAD"),
    subject: { repo: { owner: "owner", name: "name" }, key: "7" },
    branch: "agent/7",
    serverUrl: `file://${join(dir, "git")}`,
    token: "token",
    secrets: [],
  };
}

const pushed = () =>
  execFileSync(
    "git",
    [
      "-c",
      "safe.bareRepository=all",
      "-C",
      join(dir, "git", "owner", "name.git"),
      "log",
      "--format=%s",
      "agent/7",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");

test("the agent's commits go to the target repo through the bundle its git writes", async () => {
  const push = setUp();
  writeFileSync(join(push.checkout, "page.md"), "A page");
  git(push.checkout, "add", "page.md");
  git(push.checkout, "commit", "-qm", "Add page.md");

  assert.equal(await pushBranch(push), true);
  assert.deepEqual(pushed(), ["Add page.md", "Initial commit"]);
});

test("a bundle larger than its limit is refused, and nothing is pushed", async () => {
  const push = setUp();
  writeFileSync(join(push.checkout, "big.bin"), randomBytes(64 * 1024));
  git(push.checkout, "add", "big.bin");
  git(push.checkout, "commit", "-qm", "Add big.bin");

  await assert.rejects(pushBranch({ ...push, bundle: { maxBytes: 16 * 1024, ms: 60_000 } }), /16384 bytes/);
  assert.deepEqual(pushed(), ["Initial commit"]);
});

test("a bundle that takes longer than its limit is refused, its git killed", async () => {
  const push = setUp();
  writeFileSync(join(push.checkout, "page.md"), "A page");
  git(push.checkout, "add", "page.md");
  git(push.checkout, "commit", "-qm", "Add page.md");
  // The agent's git hangs on the bundle: a hook or a config of the agent's could make it.
  const hangs: AsAgent = (command, args) =>
    args.includes("bundle") ? { file: "sleep", args: ["30"], env: process.env } : push.as(command, args);

  const started = Date.now();
  await assert.rejects(
    pushBranch({ ...push, as: hangs, bundle: { maxBytes: 1024 * 1024, ms: 300 } }),
    /300 ms/,
  );
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(pushed(), ["Initial commit"]);
});

test("a bundle with a malformed object is refused: the runner's git checks what it fetches", async () => {
  const push = setUp();
  const tree = git(push.checkout, "rev-parse", "HEAD^{tree}");
  // A commit whose author has no email, which git fsck refuses.
  const bad = execFileSync(
    "git",
    ["-C", push.checkout, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
    { input: `tree ${tree}\nparent ${push.head}\nauthor bad\ncommitter bad\n\nBad\n`, encoding: "utf8" },
  ).trim();
  git(push.checkout, "update-ref", "refs/heads/agent/7", bad);

  await assert.rejects(pushBranch(push));
  assert.deepEqual(pushed(), ["Initial commit"]);
});

/** A commit someone else pushes to the target repo's `agent/7`, from a clone of their own. */
function pushedBySomeoneElse(file: string): void {
  const other = join(dir, `other-${file}`);
  git(dir, "clone", "-q", "-b", "agent/7", join(dir, "git", "owner", "name.git"), other);
  writeFileSync(join(other, file), "Theirs");
  git(other, "add", file);
  git(other, "commit", "-qm", `Add ${file}`);
  git(other, "push", "-q", "origin", "agent/7");
}

test("a commit pushed since the clone is pulled, and the agent's checkout starts from it", async () => {
  const push = setUp();
  pushedBySomeoneElse("theirs.md");

  await pullBranch(push);

  assert.equal(git(push.repo, "log", "-1", "--format=%s", "agent/7"), "Add theirs.md");
  assert.equal(git(push.checkout, "log", "-1", "--format=%s"), "Add theirs.md");
  assert.equal(git(push.checkout, "status", "--porcelain"), "");
  assert.equal(git(push.checkout, "show", "HEAD:theirs.md"), "Theirs");
});

test("a branch that diverged from the target repo's isn't pulled: it fails", async () => {
  const push = setUp();
  pushedBySomeoneElse("theirs.md");
  writeFileSync(join(push.repo, "ours.md"), "Ours");
  git(push.repo, "add", "ours.md");
  git(push.repo, "commit", "-qm", "Add ours.md");

  await assert.rejects(pullBranch(push), /diverged/);
  assert.equal(git(push.repo, "log", "-1", "--format=%s", "agent/7"), "Add ours.md");
});

test("a branch not yet on the target repo is skipped", async () => {
  const push = setUp();
  git(push.repo, "checkout", "-q", "-b", "agent/8");

  await pullBranch({ ...push, branch: "agent/8" });

  assert.equal(git(push.repo, "rev-parse", "agent/8"), push.head);
});

test("prepare leaves a committed relative symlink as committed in the agent's checkout", async () => {
  const seed = join(dir, "seed");
  git(dir, "init", "-q", "-b", "main", seed);
  mkdirSync(join(seed, ".agents/skills"), { recursive: true });
  writeFileSync(join(seed, ".agents/skills/a.md"), "A");
  mkdirSync(join(seed, ".claude"));
  symlinkSync("../.agents/skills", join(seed, ".claude/skills"));
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "Initial commit");
  const origin = join(dir, "git", "owner", "name.git");
  mkdirSync(join(dir, "git", "owner"), { recursive: true });
  git(dir, "clone", "-q", "--bare", seed, origin);

  const checkout = join(dir, "checkout");
  await prepare({
    task: "implement",
    subject: { repo: { owner: "owner", name: "name" }, key: "7" },
    kind: "ticket",
    headRef: undefined,
    serverUrl: `file://${join(dir, "git")}`,
    token: "token",
    agentToken: "agent-token",
    app: { login: "bot", id: 1 },
    repo: join(dir, "work", "repo"),
    checkout,
    home: join(dir, "home"),
    factoryRoot: process.cwd(),
    factoryView: process.cwd(),
  });

  assert.equal(readlinkSync(join(checkout, ".claude/skills")), "../.agents/skills");
  assert.equal(git(checkout, "status", "--porcelain"), "");
});
