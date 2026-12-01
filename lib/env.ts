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
import { eventFromWebhook, parseEvent, resume, type Event, type Webhook } from "./event.ts";
import { parseKey, parseRepo, repoPath, type SubjectRef } from "./subject.ts";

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
 * The event the run starts on: FACTORY_EVENT, the JSON a dispatch passes on, as the receiver does
 * for Jira; the webhook event a team repo's workflow passes on; or, for a run the factory started
 * itself, a resume.
 */
export function readEvent(run: Run, appLogin: string): Event | undefined {
  const given = set("FACTORY_EVENT");
  if (given) return parseEvent(given);
  const hook = webhook();
  if (hook) return eventFromWebhook(hook.name, hook.payload);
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
 * Starting a run on Actions: a dispatch of the workflow this run runs from, in the repo it runs
 * in, with the App's token, so the new run shares this one's concurrency group per subject.
 * GITHUB_WORKFLOW_REF names the workflow: a team repo's caller, or factory.yml itself.
 */
export function actionsHost(): Host {
  return {
    startRun: async (subject, tryNumber) => {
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
 * The agent's home folder: one of its own in RUNNER_TEMP when it runs as its own OS user
 * (FACTORY_AGENT_USER), the runner's otherwise.
 */
export const agentHome = (): string =>
  agentUserFrom(process.env) ? join(required("RUNNER_TEMP"), "factory-agent-home") : homedir();

const isEffort = (level: string): level is Effort => ["low", "medium", "high"].includes(level);

/**
 * The agent the run uses (FACTORY_AGENT, Claude by default), its model, and its effort (FACTORY_EFFORT:
 * medium when it's unset or not one of low, medium and high).
 */
export function readAgent(): { agent: AgentName; model: string; effort: Effort } {
  // A workflow passes an unset variable as an empty string.
  const set = (name: string) => (process.env[name] === "" ? undefined : process.env[name]);
  const level = set("FACTORY_EFFORT") ?? "medium";
  const effort = isEffort(level) ? level : "medium";
  const agent = set("FACTORY_AGENT") ?? "claude";
  if (agent === "claude") return { agent, model: required("FACTORY_MODEL"), effort };
  // auto lets Copilot pick the model.
  if (agent === "copilot") return { agent, model: set("FACTORY_COPILOT_MODEL") ?? "auto", effort };
  throw new Error(`FACTORY_AGENT must be claude or copilot, not '${agent}'.`);
}

/** Files that pass state between the steps of one job, and each task's own, in `temp`. */
export function stepFiles() {
  const temp = required("RUNNER_TEMP");
  return {
    temp,
    checkout: join(temp, "target"),
    stateFile: join(temp, "factory-state.json"),
    logFile: join(required("GITHUB_WORKSPACE"), ".sandcastle/logs/run.log"),
    /** The agent's MCP config, with the task's factory tool server (lib/tools/config.ts). */
    mcpConfig: join(temp, "factory-mcp.json"),
    /** What the tool server knows of the task and the run. */
    toolsScope: join(temp, "factory-tools.json"),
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
