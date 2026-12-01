// Reads the job's environment on GitHub Actions, as factory.yml and the composite action set it,
// and does what only Actions does: start a run. Only the entry points use this: the router,
// runner, tools and trackers know nothing of the host.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentName, Effort } from "./agent.ts";
import { agentUserFrom } from "./agent-user.ts";
import { connect, connectAsApp, type FactoryRepo, type Permissions } from "./github.ts";
import type { Host, Run } from "./base.ts";
import { parseTrigger, resume, triggerFromWebhook, type Trigger, type Webhook } from "./trigger.ts";
import { describeSubject, parseKey, parseRepo, repoPath, type SubjectRef } from "./subject.ts";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** A variable a workflow passes as empty when it's unset: undefined then. */
const set = (name: string): string | undefined => (process.env[name] === "" ? undefined : process.env[name]);

/** The asf-demo checkout this code runs from. */
export const FACTORY_ROOT = resolve(import.meta.dirname, "..");

const apiUrl = () => process.env.GITHUB_API_URL ?? "https://api.github.com";

/** The webhook event the workflow runs on, as GitHub passed it; none for a run started by dispatch. */
function webhook(): { name: string; payload: Webhook } | undefined {
  const name = process.env.GITHUB_EVENT_NAME ?? "";
  const path = process.env.GITHUB_EVENT_PATH;
  if (!name || name === "workflow_dispatch" || !path || !existsSync(path)) return undefined;
  return { name, payload: JSON.parse(readFileSync(path, "utf8")) as Webhook };
}

/**
 * The run's subject: FACTORY_REPO and FACTORY_NUMBER, as a dispatch's inputs set them, or else the
 * webhook event's repo and ticket or PR.
 */
export function readSubject(): SubjectRef {
  const event = webhook()?.payload;
  const repo = set("FACTORY_REPO") ?? event?.repository?.full_name ?? required("GITHUB_REPOSITORY");
  const number = set("FACTORY_NUMBER") ?? String(event?.issue?.number ?? event?.pull_request?.number ?? "");
  if (!number) throw new Error("FACTORY_NUMBER is not set, and the event names no ticket or PR.");
  return { repo: parseRepo(repo), key: parseKey(number) };
}

export function readRun(): Run {
  return {
    subject: readSubject(),
    runId: Number(required("GITHUB_RUN_ID")),
    attempt: Number(required("GITHUB_RUN_ATTEMPT")),
    // A workflow passes an unset input as an empty string: a first try.
    try: Number(process.env.FACTORY_TRY) || 1,
  };
}

/**
 * The trigger the run starts on: FACTORY_TRIGGER, the JSON a dispatch passes on, as the receiver
 * does for Jira; the webhook event a team repo's workflow passes on; or, for a run the factory
 * started itself, a resume.
 */
export function readTrigger(run: Run, appLogin: string): Trigger | undefined {
  const given = set("FACTORY_TRIGGER");
  if (given) return parseTrigger(given);
  const hook = webhook();
  if (hook) return triggerFromWebhook(hook.name, hook.payload);
  return resume(run.subject, appLogin);
}

/**
 * Where the factory's runs are, with a client on the job's GITHUB_TOKEN: the repo the workflow
 * runs in, whose artifacts hold the runs' logs.
 */
export function connectRuns(): FactoryRepo {
  return {
    gh: connect({ apiUrl: apiUrl(), token: required("FACTORY_ACTIONS_TOKEN") }),
    repo: required("GITHUB_REPOSITORY"),
  };
}

/** The factory's own repo, owner/name: where its code is, and its own tickets. */
export const ownRepo = (): string => set("FACTORY_OWN_REPO") ?? required("GITHUB_REPOSITORY");

/**
 * Whether a run of the factory is at work on a subject, as Actions shows it (Q225): a run of
 * `runs.repo` other than this one, in progress or waiting its turn, whose name carries the subject,
 * as the workflows' run-name has it, `factory · owner/name#42 · try 1`; or one of whose jobs not yet
 * done does, as factory.yml names its run job for its trigger's subject, `factory · owner/name#42 ·
 * run` (`factory / …` when a caller's workflow runs it). The separator after the subject keeps #4
 * from matching #42.
 */
export const actionsActiveRun =
  (runs: FactoryRepo, self = process.env.GITHUB_RUN_ID) =>
  async (subject: SubjectRef): Promise<boolean> => {
    const name = `factory · ${describeSubject(subject)} · `;
    for (const run of await runs.gh.activeRuns(runs.repo)) {
      if (String(run.id) === self) continue;
      if (run.name.startsWith(name)) return true;
      const jobs = await runs.gh.runJobs(runs.repo, run.id);
      if (jobs.some((job) => job.status !== "completed" && job.name.includes(name))) return true;
    }
    return false;
  };

/**
 * Starting a run on Actions: a dispatch of the workflow this run runs from, in the repo it runs
 * in, with the App's token, and the subject's queue, which the workflow's concurrency group takes.
 * GITHUB_WORKFLOW_REF names the workflow: a team repo's caller, or factory.yml itself.
 */
export function actionsHost(): Host {
  return {
    activeRun: (subject) => actionsActiveRun(connectRuns())(subject),
    startRun: async (subject, tryNumber, queue) => {
      const runsIn = required("GITHUB_REPOSITORY");
      const [path = "", ref = ""] = required("GITHUB_WORKFLOW_REF").split("@");
      const file = path.split("/").at(-1) ?? "";
      const { gh } = await connectAsApp({
        apiUrl: apiUrl(),
        clientId: required("FACTORY_APP_CLIENT_ID"),
        privateKey: required("FACTORY_APP_PRIVATE_KEY"),
        repo: parseRepo(runsIn),
        permissions: { actions: "write" },
      });
      try {
        await gh.startWorkflow(runsIn, file, ref.replace(/^refs\/heads\//, ""), {
          repo: repoPath(subject.repo),
          number: subject.key,
          try: String(tryNumber),
          queue,
        });
      } finally {
        await gh.revokeToken();
      }
    },
  };
}

/**
 * The wait between two reads, in ms, from `variable`, as FACTORY_LIVE_TEST_POLL_MS for the live
 * test; undefined, for the default, when it isn't set. Tests set it short.
 */
export function pollMs(variable: string): number | undefined {
  const value = process.env[variable];
  return value ? Number(value) : undefined;
}

/** How long a run listens after it ends, in minutes (FACTORY_LISTEN_MINUTES): 10 when unset, 0 for never. */
export const listenMinutes = (): number => Number(set("FACTORY_LISTEN_MINUTES") ?? 10);

/**
 * The agent's folder (FACTORY_AGENT_DIR): its checkout, its home and the files it shares with the
 * runner, outside the runner's home and RUNNER_TEMP, which the agent's user can't read
 * (runner/bin/agent-user.sh). In RUNNER_TEMP when unset, as in a local run or a test.
 */
const agentDir = (): string => set("FACTORY_AGENT_DIR") ?? join(required("RUNNER_TEMP"), "factory-agent");

/** The agent's own user, if it has one (FACTORY_AGENT_USER), and its view of the factory's files. */
export const agentUser = () => agentUserFrom(process.env, FACTORY_ROOT);

/** The own user of a plan beside a working task (FACTORY_PLAN_USER), if it has one, and its view of the factory's files. */
export const planUser = () => agentUserFrom(process.env, FACTORY_ROOT, "FACTORY_PLAN_USER");

/**
 * The folder of a plan beside a working task (FACTORY_PLAN_DIR): its copies and its home, which the
 * agent's user can't reach, nor it the agent's folder (runner/bin/agent-user.sh). In RUNNER_TEMP when unset.
 */
const planDir = (): string => set("FACTORY_PLAN_DIR") ?? join(required("RUNNER_TEMP"), "factory-plan");

/**
 * The agent's home folder: one of its own in the agent's folder when it runs as its own OS user
 * (FACTORY_AGENT_USER), the runner's otherwise.
 */
export const agentHome = (): string => (agentUser() ? join(agentDir(), "home") : homedir());

const isEffort = (level: string): level is Effort => ["low", "medium", "high"].includes(level);

/**
 * The agent the run uses (FACTORY_AGENT, Claude by default), its model, its effort (FACTORY_EFFORT:
 * medium when it's unset or not one of low, medium and high), and the effort of a plan beside a
 * working task (FACTORY_BESIDE_EFFORT, Q275: the effort's when it's unset or not one of them).
 */
export function readAgent(): { agent: AgentName; model: string; effort: Effort; besideEffort: Effort } {
  // A workflow passes an unset variable as an empty string.
  const set = (name: string) => (process.env[name] === "" ? undefined : process.env[name]);
  const level = set("FACTORY_EFFORT") ?? "medium";
  const effort = isEffort(level) ? level : "medium";
  const beside = set("FACTORY_BESIDE_EFFORT") ?? effort;
  const efforts = { effort, besideEffort: isEffort(beside) ? beside : effort };
  const agent = set("FACTORY_AGENT") ?? "claude";
  if (agent === "claude") return { agent, model: required("FACTORY_MODEL"), ...efforts };
  // auto lets Copilot pick the model.
  if (agent === "copilot") return { agent, model: set("FACTORY_COPILOT_MODEL") ?? "auto", ...efforts };
  throw new Error(`FACTORY_AGENT must be claude or copilot, not '${agent}'.`);
}

/**
 * Files that pass state between the steps of one job, and each task's own. The runner's own in
 * `temp`, RUNNER_TEMP: the run's state and its private repo, from which it pushes. What the agent
 * works in or reads in the agent's folder (agentDir): its checkout, the run log, the MCP config,
 * and each task's inputs.
 */
export function stepFiles() {
  const temp = required("RUNNER_TEMP");
  const agent = agentDir();
  return {
    temp,
    stateFile: join(temp, "factory-state.json"),
    /** The runner's own clone of the target repo, which the agent can't reach (lib/workspace.ts). */
    repo: join(temp, "factory-repo"),
    agent,
    /** The folder of a plan beside a working task (planDir). */
    plan: planDir(),
    checkout: join(agent, "target"),
    logFile: join(agent, "run.log"),
    /** The agent's MCP config: the run's factory tool server's URL and bearer (lib/tools/config.ts). */
    mcpConfig: join(agent, "factory-mcp.json"),
  };
}

/**
 * When the job started, in ms, as its first step records it: the run's time counts from there; now
 * when it isn't set.
 */
export const jobStarted = (): number => Number(process.env.FACTORY_JOB_STARTED) || Date.now();

/** Connects as the App, with a fresh installation token for the run's target repo. */
export function connectFromEnv(run: Pick<Run, "subject">) {
  return connectAsApp({
    apiUrl: apiUrl(),
    clientId: required("FACTORY_APP_CLIENT_ID"),
    privateKey: required("FACTORY_APP_PRIVATE_KEY"),
    repo: run.subject.repo,
  });
}

export { apiUrl };

/** A fresh installation token for `repo` (owner/name), with only `permissions`. */
export async function mintToken(repo: string, permissions: Permissions): Promise<string> {
  const { token } = await connectAsApp({
    apiUrl: apiUrl(),
    clientId: required("FACTORY_APP_CLIENT_ID"),
    privateKey: required("FACTORY_APP_PRIVATE_KEY"),
    repo: parseRepo(repo),
    permissions,
  });
  return token;
}

/** Masks a secret in the job's logs. */
export const mask = (value: string): void => {
  console.log(`::add-mask::${value}`);
};
