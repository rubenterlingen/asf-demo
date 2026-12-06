// A world to run factory jobs in: a fake GitHub, a fake Jira, a target repo as a bare git repo on
// disk, a fake agent on PATH, and a fresh runner per job. A job runs the same three commands the
// action runs.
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
import { dirname, join, resolve } from "node:path";
import { APP_KEYS, FACTORY_REPO, CLIENT_ID, ACTIONS_TOKEN, FakeGitHub } from "./fake-github.ts";
import { FakeJira, JIRA_EMAIL, JIRA_SECRET, JIRA_TOKEN } from "./fake-jira.ts";
import type { AgentName } from "../../lib/agent.ts";
import { parseTrigger } from "../../lib/trigger.ts";
import { connectAsApp } from "../../lib/github.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import type { ReceiverConfig } from "../../lib/receiver.ts";
import { route, type Routed } from "../../lib/router.ts";
import { TASK_LABELS } from "../../lib/tasks.ts";
import type { Scenario } from "./fake-claude.ts";

const ROOT = resolve(import.meta.dirname, "../..");
/** The real git, which the fake one on a job's PATH runs. */
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
export const REPO = "rubenterlingen/portfolio";

let seedTemplateOrigin: string | undefined;
function seedTemplate(): string {
  if (seedTemplateOrigin) return seedTemplateOrigin;

  const dir = mkdtempSync(join(tmpdir(), "factory-test-template-"));
  try {
    const origin = join(dir, "git", `${REPO}.git`);
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "--bare", "-b", "main");
    const seed = join(dir, "seed");
    git(dir, "clone", "-q", origin, seed);
    writeFileSync(join(seed, "README.md"), "# portfolio\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "Initial commit");
    git(seed, "push", "-q", "origin", "main");
    process.once("exit", () => {
      rmSync(dir, { recursive: true, force: true });
    });
    seedTemplateOrigin = origin;
    return origin;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** The workflow a run starts its next try or another subject's run with, as Actions names it. */
export const WORKFLOW_REF = `${FACTORY_REPO}/.github/workflows/factory-events.yml@refs/heads/main`;

export type Exit = { code: number | null; output: string };

/** The trigger a run starts on, as JSON (lib/trigger.ts). */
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
};

export type JobOptions = {
  /** A GitHub number, or a Jira key. */
  number: number | string;
  /**
   * The trigger the run starts on; by default none, as for a run the factory started itself, which
   * resumes where the subject says. With `task`, a person's label for it.
   */
  event?: Partial<Payload>;
  /**
   * Starts the run at this task, by its label, as a person adds it, unless `event` is given:
   * implement by default; null for none, as a run the factory started resumes.
   */
  task?: string | null;
  /** What the fake agent does: in every task, or per task as `{ tasks: { <task>: scenario } }`. */
  claude?: Scenario | { tasks: Record<string, Scenario> };
  /** The GitHub webhook event the run starts on, as a team repo's workflow passes it on. */
  webhook?: { name: string; payload: object };
  /** The run's GITHUB_RUN_ID; by default one of its own. */
  runId?: string;
  /** The run's GITHUB_RUN_ATTEMPT: 1, or more for a re-run of `runId`. */
  attempt?: number;
  /** The agent the run uses, as `vars.FACTORY_AGENT` picks it (the tests default to claude); "" for unset. */
  agent?: AgentName | "";
  /** The models, as `vars.FACTORY_MODEL_HIGH` and `_MEDIUM` set them: `model-high` and `model-medium` by default. */
  models?: { high: string; medium: string };
  /** The agent's effort, as `vars.FACTORY_EFFORT` sets it: unset by default, which a workflow passes as empty. */
  effort?: string;
  /** Run from a checkout of asf-demo without node_modules, as the action's Begin and end can. */
  uninstalled?: boolean;
  /** Which try of the run this is, as a retry's dispatch says (default 1). */
  try?: number;
  /** The queue the run waited in, as its dispatch or caller says (FACTORY_QUEUE): none by default. */
  queue?: string;
  /** Every task's own time limit, in minutes: a fraction for a test. */
  agentMinutes?: number;
  /** When the job started, in ms, as its first step records it; by default when Begin starts. */
  jobStartedAt?: number;
  /** How often a working task reads its subjects, in ms; by default the runner's own 30 s. */
  pollMs?: number;
  /** The poll schedule, as FACTORY_POLL_STEPS writes it: by default 30 s throughout, so a short job doesn't poll. */
  pollSteps?: string;
  /** How long a plan beside a working task gets, in ms; by default the runner's own 10 minutes. */
  besideMs?: number;
  /** How long the run listens after it ends, in minutes (FACTORY_LISTEN_MINUTES): by default 0, off. */
  listenMinutes?: number;
  /** Run the agent as its own OS user, `factory-agent`, through the fake `sudo` (test/support/fake-sudo.ts). */
  agentUser?: boolean;
};

export class World {
  readonly gh = new FakeGitHub(REPO);
  readonly jira = new FakeJira();
  readonly dir = mkdtempSync(join(tmpdir(), "factory-test-"));
  readonly origin = join(this.dir, "git", `${REPO}.git`);
  private runs = 0;
  private commits = 0;

  static async create(): Promise<World> {
    const world = new World();
    await world.gh.start();
    await world.jira.start();
    world.gh.artifactDir = world.artifacts;
    world.seedOrigin();
    world.installFakeClaude();
    return world;
  }

  async dispose(): Promise<void> {
    // A fake agent that hangs and that no run killed, as one left behind without an agent user, ends
    // here, as the job's end ends it on a runner.
    const hung = join(this.dir, "hung-agents");
    for (const pid of existsSync(hung) ? readFileSync(hung, "utf8").split("\n").filter(Boolean) : []) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    await this.gh.stop();
    await this.jira.stop();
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

  /** Makes origin refuse every push from now on, as a target repo that is down does. */
  refusePushes(): void {
    const hook = join(this.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'the remote is down' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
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

  /** The App's credentials and Jira's, against the fakes, as an entry point reads them. */
  get appEnv(): Record<string, string> {
    return {
      FACTORY_APP_CLIENT_ID: CLIENT_ID,
      FACTORY_APP_PRIVATE_KEY: APP_KEYS.privateKey,
      JIRA_API_URL: this.jira.url,
      JIRA_EMAIL,
      JIRA_API_TOKEN: JIRA_TOKEN,
    };
  }

  /** The webhook receiver's config, against the fakes. */
  receiverConfig(): ReceiverConfig {
    return {
      clientId: CLIENT_ID,
      privateKey: APP_KEYS.privateKey,
      factoryRepo: FACTORY_REPO,
      ref: "main",
      apiUrl: this.gh.url,
      jiraSecret: JIRA_SECRET,
      env: this.env,
    };
  }

  /** A trigger as JSON, with ruben's comment on the subject `payload` names by default. */
  payload(payload: Partial<Payload> & { number: number | string }): Payload {
    return {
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
      ...payload,
    };
  }

  /**
   * The routing step on one trigger, in process, as a run's begins with, in `queue` when given: its line and the step it
   * picked. The exit is 1 when routing threw.
   */
  async route(
    payload: Partial<Payload> & { number: number | string },
    queue?: string,
  ): Promise<Exit & { routed?: Routed }> {
    const credentials = { apiUrl: this.gh.url, clientId: CLIENT_ID, privateKey: APP_KEYS.privateKey };
    try {
      const parsed = parseTrigger(JSON.stringify(this.payload(payload)));
      const target = await connectAsApp({ ...credentials, repo: parsed.subject.repo });
      const routed = await route(parsed, {
        gh: target.gh,
        trackers: connectTrackers(target.gh, this.env),
        appLogin: target.login,
        ...(queue ? { queue } : {}),
      });
      return { code: 0, output: `${routed.line}\n`, routed };
    } catch (error) {
      return { code: 1, output: `${String(error)}\n` };
    }
  }

  /** Starts a job on a fresh runner. Each command is run when the returned job asks for it. */
  job(options: JobOptions): Job {
    return new Job(this, options, ++this.runs);
  }

  private seedOrigin(): void {
    mkdirSync(dirname(this.origin), { recursive: true });
    cpSync(seedTemplate(), this.origin, { recursive: true });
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
    // sudo, for a job whose agent runs as its own user; setfacl logs what the run shares with it.
    writeFileSync(
      join(this.bin, "sudo"),
      `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/test/support/fake-sudo.ts" "$@"\n`,
    );
    // As the real one, it can't change what another user owns, here a folder with a .not-the-runners
    // file in it.
    writeFileSync(
      join(this.bin, "setfacl"),
      `#!/bin/sh\necho "$*" >> "$FAKE_SUDO_DIR/setfacl"\n` +
        `for p; do [ -d "$p" ] && [ -n "$(find "$p" -name .not-the-runners)" ] && { echo "setfacl: $p: Operation not permitted" >&2; exit 1; }; done\nexit 0\n`,
    );
    // git, which logs each call before it runs the real one: the HOME and folder it ran with, and its
    // arguments, one line each (gitCalls).
    writeFileSync(
      join(this.bin, "git"),
      `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$HOME" "$(pwd)" "$*" >> "${this.gitLog}"\nexec "${REAL_GIT}" "$@"\n`,
    );
    for (const name of ["sudo", "setfacl", "git"]) chmodSync(join(this.bin, name), 0o755);
  }

  /** The factory's Actions artifacts, one folder per artifact: every job uploads its log here. */
  get artifacts(): string {
    return join(this.dir, "artifacts");
  }

  private get gitLog(): string {
    return join(this.dir, "git-calls");
  }

  /** Each git the world's jobs ran from PATH: the HOME and folder it ran with, and its arguments. */
  gitCalls(): { home: string; cwd: string; args: string }[] {
    if (!existsSync(this.gitLog)) return [];
    return readFileSync(this.gitLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [home = "", cwd = "", args = ""] = line.split("\t");
        return { home, cwd, args };
      });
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

  constructor(world: World, options: JobOptions, run: number) {
    this.world = world;
    this.options = options;
    this.runId = options.runId ?? String(9000 + run);
    // A fresh runner per attempt, as on Actions.
    this.runner = join(world.dir, `runner-${this.runId}-${String(options.attempt ?? 1)}`);
    for (const dir of ["temp", "workspace", "home", "sudo"])
      mkdirSync(join(this.runner, dir), { recursive: true });
  }

  get artifacts(): string {
    return this.world.artifacts;
  }

  /** Which try of the run this job is. */
  get tryNumber(): number {
    return this.options.try ?? 1;
  }

  get home(): string {
    return join(this.runner, "home");
  }

  /** The variables the job's steps exported for later steps. */
  get exported(): string {
    const file = join(this.runner, "github-env");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  /** The agent's folder (lib/env.ts stepFiles): its checkout, its home, the run log and each task's files. */
  get agentDir(): string {
    return join(this.runner, "temp", "factory-agent");
  }

  /** The folder of the plan beside a working task (lib/env.ts stepFiles): its copies and its home. */
  get planDir(): string {
    return join(this.runner, "temp", "factory-plan");
  }

  get checkout(): string {
    return join(this.agentDir, "target");
  }

  /** What the fake `sudo` and `setfacl` were asked, by file: `calls`, `setfacl`. */
  sudoLog(file: "calls" | "setfacl"): string {
    const path = join(this.runner, "sudo", file);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  /** The run's state on the runner, as Begin wrote it and the runner keeps it. */
  get state(): Record<string, unknown> | undefined {
    const file = join(this.runner, "temp", "factory-state.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : undefined;
  }

  /** Runs begin, run and end, as the action does on a job that isn't cancelled. */
  async all(): Promise<{ begin: Exit; run: Exit; end: Exit }> {
    const begin = await this.begin();
    const run = begin.code === 0 ? await this.run() : { code: null, output: "skipped" };
    const end = await this.end();
    return { begin, run, end };
  }

  /** Begins the job; with `task` and no event, a person's label for the task starts it. */
  begin(): Promise<Exit> {
    const { task = "implement", event, webhook, number } = this.options;
    if (task && !event && !webhook && typeof number === "number") {
      const subject = this.world.gh.subjects.get(number);
      const label = task === "retro" ? "agent:retro" : `agent:${task}`;
      // The task's label alone shows where the run starts: another one left on would compete.
      if (subject) subject.labels = [...subject.labels.filter((l) => !TASK_LABELS.includes(l)), label];
    }
    return this.node("runner/bin/begin.ts");
  }

  run(): Promise<Exit> {
    return this.node("runner/run.ts");
  }

  /** Starts run.ts, waits for the fake agent to start, and stops it the way a cancelled job does. */
  cancelRun(): Promise<Exit> {
    return this.hangingRun((child) => child.kill("SIGINT"));
  }

  /** Starts run.ts with an agent that hangs, until the task's own time limit (`agentMinutes`) stops it. */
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
    const { event, number } = this.options;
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
      FAKE_SERVER_URL: `file://${join(this.world.dir, "git")}`,
      GITHUB_REPOSITORY: FACTORY_REPO,
      GITHUB_WORKFLOW_REF: WORKFLOW_REF,
      GITHUB_EVENT_NAME: this.options.webhook?.name ?? "workflow_dispatch",
      GITHUB_EVENT_PATH: this.webhookFile(),
      GITHUB_RUN_ID: this.runId,
      GITHUB_RUN_ATTEMPT: String(this.options.attempt ?? 1),
      GITHUB_REF: "refs/heads/main",
      FACTORY_REPO: this.options.webhook ? "" : REPO,
      FACTORY_NUMBER: this.options.webhook ? "" : String(number),
      FACTORY_TRY: this.options.try === undefined ? "" : String(this.options.try),
      FACTORY_TRIGGER: event ? JSON.stringify(this.world.payload({ number, ...event })) : "",
      FACTORY_QUEUE: this.options.queue ?? "",
      FACTORY_APP_CLIENT_ID: CLIENT_ID,
      FACTORY_APP_PRIVATE_KEY: APP_KEYS.privateKey,
      FACTORY_MODEL_HIGH: this.options.models?.high ?? "model-high",
      FACTORY_MODEL_MEDIUM: this.options.models?.medium ?? "model-medium",
      FACTORY_AGENT_MINUTES: this.options.agentMinutes === undefined ? "" : String(this.options.agentMinutes),
      FACTORY_POLL_MS: this.options.pollMs === undefined ? "" : String(this.options.pollMs),
      FACTORY_POLL_STEPS: this.options.pollSteps ?? "30s",
      FACTORY_BESIDE_MS: this.options.besideMs === undefined ? "" : String(this.options.besideMs),
      FACTORY_LISTEN_MINUTES: String(this.options.listenMinutes ?? 0),
      FACTORY_AGENT_USER: this.options.agentUser ? "factory-agent" : "",
      FACTORY_PLAN_USER: this.options.agentUser ? "factory-plan" : "",
      FAKE_SUDO_DIR: join(this.runner, "sudo"),
      FACTORY_JOB_STARTED: this.options.jobStartedAt === undefined ? "" : String(this.options.jobStartedAt),
      FACTORY_ACTIONS_TOKEN: ACTIONS_TOKEN,
      FACTORY_ARTIFACT_DIR: this.artifacts,
      CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token",
      FACTORY_AGENT: this.options.agent ?? "claude",
      FACTORY_EFFORT: this.options.effort ?? "",
      COPILOT_GITHUB_TOKEN: "fake-copilot-token",
      FAKE_CLAUDE: JSON.stringify(this.options.claude ?? {}),
      FAKE_HUNG_AGENTS: join(this.world.dir, "hung-agents"),
    };
  }

  /** The webhook's payload as a file, as Actions gives a workflow its event. */
  private webhookFile(): string {
    const file = join(this.runner, "event.json");
    if (this.options.webhook) writeFileSync(file, JSON.stringify(this.options.webhook.payload));
    return file;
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
