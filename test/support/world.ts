// A world to run factory jobs in: a fake GitHub, a fake Jira, a fake Redis for the subjects' locks, a target repo
// as a bare git repo on disk, a fake Claude on PATH, and a fresh runner per job. A job runs the
// same three commands the action runs.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { APP_KEYS, FACTORY_REPO, CLIENT_ID, ACTIONS_TOKEN, FakeGitHub } from "./fake-github.ts";
import { FakeJira, JIRA_EMAIL, JIRA_SECRET, JIRA_TOKEN } from "./fake-jira.ts";
import { FakeRedis, REDIS_TOKEN } from "./fake-redis.ts";
import type { AgentName } from "../../lib/agent.ts";
import { parseEvent } from "../../lib/event.ts";
import { connectAsApp } from "../../lib/github.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import type { ReceiverConfig } from "../../lib/receiver.ts";
import { routeEvent } from "../../lib/router.ts";
import { parseRepo } from "../../lib/subject.ts";
import type { Scenario } from "./fake-claude.ts";

const ROOT = resolve(import.meta.dirname, "../..");
export const REPO = "rubenterlingen/portfolio";

export type Exit = { code: number | null; output: string };

/** The event the router receives, as JSON. */
export type Payload = {
  repo: string;
  /** A GitHub number, or a Jira key. */
  number: number | string;
  kind: "ticket" | "pr";
  event: string;
  action: string | null;
  actor: string;
  label: string | null;
  comment_id: number | null;
  review_id: number | null;
  /** A retry's task and try. */
  task?: string;
  try?: number;
};

export type JobOptions = {
  /** A GitHub number, or a Jira key. */
  number: number | string;
  task?: string;
  interruptible?: boolean;
  claude?: Scenario;
  promptArgs?: Record<string, string>;
  maxIterations?: number;
  /** The run's GITHUB_RUN_ID; by default one of its own. */
  runId?: string;
  /** The run's GITHUB_RUN_ATTEMPT: 1, or more for a re-run of `runId`. */
  attempt?: number;
  /** The agent the run uses, as `vars.FACTORY_AGENT` picks it (default claude). */
  agent?: AgentName;
  /** The agent's effort, as `vars.FACTORY_EFFORT` sets it: unset by default, which a workflow passes as empty. */
  effort?: string;
  /** Run as `.github/workflows/<workflow>.yml` does: its task, prompt, iterations and interruptible. */
  workflow?: string;
  /** Run from a checkout of asf-demo without node_modules, as the action's Begin and cleanup can. */
  uninstalled?: boolean;
  /** Which try of its task the run is, as a retry's workflow input says (default 1). */
  try?: number;
  /** The working comment the router handed the run, as its workflow input says (an ID, after `r` for a review comment); none by default. */
  workingComment?: number | string;
  /** The agent's own time limit, in minutes: a fraction for a test. */
  agentMinutes?: number;
  /** When the job started, in ms, as its first step records it; by default when run.ts starts. */
  jobStartedAt?: number;
};

/** What a task workflow passes to the run action. */
function readWorkflow(name: string): Partial<JobOptions> & { promptFile: string } {
  const yaml = readFileSync(join(ROOT, ".github/workflows", `${name}.yml`), "utf8");
  const value = (key: string) => new RegExp(`^ +${key}: (.+)$`, "m").exec(yaml)?.[1];
  const promptFile = value("prompt-file");
  if (!promptFile) throw new Error(`${name}.yml runs no task`);
  const iterations = value("max-iterations");
  return {
    task: value("task") ?? name,
    interruptible: value("interruptible") === "true",
    ...(iterations ? { maxIterations: Number(iterations) } : {}),
    promptFile: join(ROOT, promptFile),
  };
}

export class World {
  readonly gh = new FakeGitHub(REPO);
  readonly jira = new FakeJira();
  readonly redis = new FakeRedis();
  readonly dir = mkdtempSync(join(tmpdir(), "factory-test-"));
  readonly origin = join(this.dir, "git", `${REPO}.git`);
  private runs = 0;
  private commits = 0;

  static async create(): Promise<World> {
    const world = new World();
    await world.gh.start();
    await world.jira.start();
    await world.redis.start();
    world.gh.artifactDir = world.artifacts;
    world.seedOrigin();
    world.installFakeClaude();
    return world;
  }

  async dispose(): Promise<void> {
    await this.gh.stop();
    await this.jira.stop();
    await this.redis.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Creates a branch on origin with one extra commit, as a PR's head branch. */
  branch(name: string): void {
    const clone = join(this.dir, `branch-${name.replace(/\W/g, "-")}`);
    git(this.dir, "clone", "-q", this.origin, clone);
    git(clone, "checkout", "-q", "-b", name);
    writeFileSync(join(clone, "branch.txt"), name);
    git(clone, "add", ".");
    git(clone, "commit", "-qm", `Start ${name}`);
    git(clone, "push", "-q", "origin", name);
  }

  /** Commits `files`, by their path in the repo, on origin's default branch. */
  commitToMain(files: Record<string, string>): void {
    const clone = join(this.dir, `main-${String(++this.commits)}`);
    git(this.dir, "clone", "-q", this.origin, clone);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(clone, path), content);
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "Add files");
    git(clone, "push", "-q", "origin", "main");
  }

  /** The files on a branch of origin, or undefined when the branch doesn't exist. */
  filesOn(branch: string): string[] | undefined {
    try {
      return git(this.origin, "ls-tree", "--name-only", branch).split("\n").filter(Boolean);
    } catch {
      return undefined;
    }
  }

  /** Jira's credentials and URL, against the fake, as Begin, End and the receiver read them. */
  get env(): NodeJS.ProcessEnv {
    return { JIRA_API_URL: this.jira.url, JIRA_EMAIL, JIRA_API_TOKEN: JIRA_TOKEN };
  }

  /** The webhook receiver's config, against the fakes, with webhook secret `secret`. */
  receiverConfig(secret: string): ReceiverConfig {
    return {
      secret,
      clientId: CLIENT_ID,
      privateKey: APP_KEYS.privateKey,
      factoryRepo: FACTORY_REPO,
      ref: "main",
      apiUrl: this.gh.url,
      redis: { url: this.redis.url, token: REDIS_TOKEN },
      jiraSecret: JIRA_SECRET,
      env: this.env,
    };
  }

  /**
   * Routes one event in process under its subject's lock, as the receiver and a run's end do.
   * `payload` overrides the defaults. The exit is 1 when routing threw.
   */
  async route(payload: Partial<Payload> & { number: number }): Promise<Exit> {
    const event: Payload = {
      repo: REPO,
      kind:
        typeof payload.number === "number"
          ? (this.gh.subjects.get(payload.number)?.kind ?? "ticket")
          : "ticket",
      event: "issue_comment",
      action: "created",
      actor: "ruben",
      label: null,
      comment_id: null,
      review_id: null,
      ...payload,
    };
    const credentials = { apiUrl: this.gh.url, clientId: CLIENT_ID, privateKey: APP_KEYS.privateKey };
    try {
      const parsed = parseEvent(JSON.stringify(event));
      const target = await connectAsApp({ ...credentials, repo: parsed.subject.repo });
      const factory = await connectAsApp({ ...credentials, repo: parseRepo(FACTORY_REPO) });
      const router = {
        target: target.gh,
        trackers: connectTrackers(target.gh, this.env),
        factory: { gh: factory.gh, repo: FACTORY_REPO },
        ref: "main",
        appLogin: target.login,
      };
      const config = this.receiverConfig("");
      return { code: 0, output: `${(await routeEvent(parsed, router, config.redis, [])).line}\n` };
    } catch (error) {
      return { code: 1, output: `${String(error)}\n` };
    }
  }

  /** Starts a job on a fresh runner. Each command is run when the returned job asks for it. */
  job(options: JobOptions): Job {
    return new Job(this, options, ++this.runs);
  }

  private seedOrigin(): void {
    mkdirSync(this.origin, { recursive: true });
    git(this.origin, "init", "-q", "--bare", "-b", "main");
    const seed = join(this.dir, "seed");
    git(this.dir, "clone", "-q", this.origin, seed);
    writeFileSync(join(seed, "README.md"), "# portfolio\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "Initial commit");
    git(seed, "push", "-q", "origin", "main");
  }

  /**
   * The fake agent on PATH, as `claude` and as `copilot`, and a fake `gh`: it echoes its stdin to
   * stdout, names its arguments on stderr, and exits with 3.
   */
  private installFakeClaude(): void {
    mkdirSync(this.bin);
    writeFileSync(join(this.bin, "gh"), `#!/bin/sh\ncat\necho "gh got: $*" >&2\nexit 3\n`);
    chmodSync(join(this.bin, "gh"), 0o755);
    for (const name of ["claude", "copilot"]) {
      const bin = join(this.bin, name);
      writeFileSync(
        bin,
        `#!/bin/sh\nFAKE_AGENT=${name} exec "${process.execPath}" "${ROOT}/test/support/fake-claude.ts" "$@"\n`,
      );
      chmodSync(bin, 0o755);
    }
  }

  /** The factory's Actions artifacts, one folder per artifact: every job uploads its log here. */
  get artifacts(): string {
    return join(this.dir, "artifacts");
  }

  get bin(): string {
    return join(this.dir, "bin");
  }

  /** A copy of the asf-demo files a run uses, without node_modules: a checkout before the install. */
  get uninstalled(): string {
    const root = join(this.dir, "asf-demo");
    if (!existsSync(root)) {
      for (const path of ["package.json", "lib", "runner", ".agents", "docs"])
        cpSync(join(ROOT, path), join(root, path), { recursive: true });
    }
    return root;
  }
}

export class Job {
  readonly runner: string;
  readonly runId: string;

  private readonly world: World;
  private readonly options: JobOptions;

  private readonly promptFile: string;

  constructor(world: World, options: JobOptions, run: number) {
    this.world = world;
    const workflow = options.workflow ? readWorkflow(options.workflow) : undefined;
    this.options = { ...workflow, ...options };
    this.promptFile = workflow?.promptFile ?? join(ROOT, "test/support/prompt.md");
    this.runId = options.runId ?? String(9000 + run);
    // A fresh runner per attempt, as on Actions.
    this.runner = join(world.dir, `runner-${this.runId}-${String(options.attempt ?? 1)}`);
    for (const dir of ["temp", "workspace", "home"]) mkdirSync(join(this.runner, dir), { recursive: true });
  }

  get artifacts(): string {
    return this.world.artifacts;
  }

  get home(): string {
    return join(this.runner, "home");
  }

  /** The variables the job's steps exported for later steps. */
  get exported(): string {
    const file = join(this.runner, "github-env");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  get checkout(): string {
    return join(this.runner, "temp", "target");
  }

  /** Runs begin, run and end, as the action does on a job that isn't cancelled, then completes its run. */
  async all(): Promise<{ begin: Exit; run: Exit; end: Exit }> {
    const begin = await this.begin();
    const run = begin.code === 0 ? await this.run() : { code: null, output: "skipped" };
    const end = await this.end();
    const actions = this.world.gh.workflowRuns.find((r) => String(r.id) === this.runId);
    if (actions) actions.status = "completed";
    return { begin, run, end };
  }

  /**
   * Begins the job, in progress on Actions under its own run, unless the router started that run.
   * A re-run puts the run's new attempt in progress.
   */
  begin(): Promise<Exit> {
    const { gh } = this.world;
    const attempt = this.options.attempt ?? 1;
    const run = gh.workflowRuns.find((r) => String(r.id) === this.runId);
    if (!run) {
      gh.addRun(Number(this.runId), this.options.task ?? "implement", this.options.number, { attempt });
    } else if (run.attempt < attempt) {
      run.attempt = attempt;
      run.status = "in_progress";
    }
    return this.node("runner/bin/begin.ts");
  }

  run(): Promise<Exit> {
    return this.node("runner/run.ts");
  }

  /** Starts run.ts, waits for the fake Claude to start, and stops it the way a cancelled job does. */
  cancelRun(): Promise<Exit> {
    return this.hangingRun((child) => child.kill("SIGINT"));
  }

  /** Starts run.ts with an agent that hangs, until the run's own time limit (`agentMinutes`) stops it. */
  timeoutRun(): Promise<Exit> {
    return this.hangingRun();
  }

  /** Runs run.ts with an agent that hangs once started; `stop` is called on run.ts then. */
  private async hangingRun(stop?: (child: ReturnType<typeof spawn>) => void): Promise<Exit> {
    const started = join(this.runner, "claude-started");
    const exit = await this.node(
      "runner/run.ts",
      { FAKE_CLAUDE: JSON.stringify({ ...this.options.claude, hangAfter: started }) },
      (child) => {
        const timer = setInterval(() => {
          if (existsSync(started)) {
            clearInterval(timer);
            stop?.(child);
          }
        }, 50);
        child.on("exit", () => {
          clearInterval(timer);
        });
      },
    );
    // On a runner, the job's end kills what's left; here the test does.
    try {
      process.kill(Number(readFileSync(started, "utf8")));
    } catch {
      // Already gone.
    }
    return exit;
  }

  end(): Promise<Exit> {
    return this.node("runner/bin/end.ts");
  }

  /** The log the job uploaded, or undefined when it uploaded none. */
  uploadedLog(): string | undefined {
    const file = join(
      this.artifacts,
      `sandcastle-log-${this.runId}-${String(this.options.attempt ?? 1)}`,
      "run.log",
    );
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }

  private env(): NodeJS.ProcessEnv {
    const { gh } = this.world;
    // As on Actions, what an earlier step exported is in every later step's environment.
    const exported = Object.fromEntries(
      this.exported
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    return {
      ...exported,
      ...this.world.env,
      PATH: `${this.world.bin}:${process.env.PATH ?? ""}`,
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      HOME: this.home,
      RUNNER_TEMP: join(this.runner, "temp"),
      GITHUB_ENV: join(this.runner, "github-env"),
      GITHUB_WORKSPACE: join(this.runner, "workspace"),
      GITHUB_API_URL: gh.url,
      GITHUB_SERVER_URL: `file://${join(this.world.dir, "git")}`,
      GITHUB_REPOSITORY: "rubenterlingen/asf-demo",
      GITHUB_RUN_ID: this.runId,
      GITHUB_RUN_ATTEMPT: String(this.options.attempt ?? 1),
      GITHUB_REF: "refs/heads/main",
      FACTORY_TASK: this.options.task ?? "implement",
      FACTORY_REPO: REPO,
      FACTORY_NUMBER: String(this.options.number),
      FACTORY_INTERRUPTIBLE: String(this.options.interruptible ?? false),
      FACTORY_APP_CLIENT_ID: CLIENT_ID,
      FACTORY_APP_PRIVATE_KEY: APP_KEYS.privateKey,
      FACTORY_MODEL: "claude-opus-5-5",
      FACTORY_MAX_ITERATIONS: String(this.options.maxIterations ?? 3),
      FACTORY_TRY: this.options.try === undefined ? "" : String(this.options.try),
      FACTORY_WORKING_COMMENT:
        this.options.workingComment === undefined ? "" : String(this.options.workingComment),
      KV_REST_API_URL: this.world.redis.url,
      KV_REST_API_TOKEN: REDIS_TOKEN,
      FACTORY_ROUTE_RETRY_MS: "50,50",
      FACTORY_AGENT_MINUTES: this.options.agentMinutes === undefined ? "" : String(this.options.agentMinutes),
      FACTORY_JOB_STARTED: this.options.jobStartedAt === undefined ? "" : String(this.options.jobStartedAt),
      FACTORY_ACTIONS_TOKEN: ACTIONS_TOKEN,
      FACTORY_PROMPT_FILE: this.promptFile,
      FACTORY_PROMPT_ARGS: JSON.stringify(this.options.promptArgs ?? { EXTRA: "-" }),
      FACTORY_ARTIFACT_DIR: this.artifacts,
      CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token",
      FACTORY_AGENT: this.options.agent ?? "",
      FACTORY_EFFORT: this.options.effort ?? "",
      FACTORY_COPILOT_MODEL: "copilot-fake-model",
      COPILOT_GITHUB_TOKEN: "fake-copilot-token",
      FAKE_CLAUDE: JSON.stringify(this.options.claude ?? {}),
    };
  }

  private node(
    script: string,
    extraEnv: NodeJS.ProcessEnv = {},
    onSpawn?: (child: ReturnType<typeof spawn>) => void,
  ): Promise<Exit> {
    const root = this.options.uninstalled ? this.world.uninstalled : ROOT;
    return spawnNode(script, { ...this.env(), ...extraEnv }, onSpawn, root);
  }
}

/** Runs one of ASF's entry points as a process, from an asf-demo root. */
function spawnNode(
  script: string,
  env: NodeJS.ProcessEnv,
  onSpawn?: (child: ReturnType<typeof spawn>) => void,
  root = ROOT,
): Promise<Exit> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, script)], { cwd: root, env });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    onSpawn?.(child);
    child.on("close", (code) => {
      done({ code, output });
    });
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Seed",
      GIT_AUTHOR_EMAIL: "seed@example.com",
      GIT_COMMITTER_NAME: "Seed",
      GIT_COMMITTER_EMAIL: "seed@example.com",
    },
  });
}
