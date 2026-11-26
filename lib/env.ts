// Reads the job's environment, as the composite action sets it. Only the entry points use this.
import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentName, Effort } from "./agent.ts";
import { connect, connectAsApp, githubIssues, type Asf, type Permissions } from "./github.ts";
import type { TrackerOf } from "./tracker.ts";
import type { Run } from "./base.ts";
import { parseRef } from "./reply.ts";
import { parseKey, parseRepo } from "./subject.ts";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** The asf-demo checkout this code runs from. */
export const ASF_ROOT = resolve(import.meta.dirname, "..");

const apiUrl = () => process.env.GITHUB_API_URL ?? "https://api.github.com";

export function readRun(): Run {
  const interruptible = required("ASF_INTERRUPTIBLE");
  if (interruptible !== "true" && interruptible !== "false") {
    throw new Error(`ASF_INTERRUPTIBLE must be true or false, not '${interruptible}'.`);
  }
  return {
    task: required("ASF_TASK"),
    subject: { repo: parseRepo(required("ASF_REPO")), key: parseKey(required("ASF_NUMBER")) },
    interruptible: interruptible === "true",
    runId: Number(required("GITHUB_RUN_ID")),
    attempt: Number(required("GITHUB_RUN_ATTEMPT")),
    // A workflow passes an unset input as an empty string: a first try, or no working comment.
    try: Number(process.env.ASF_TRY) || 1,
    workingComment: parseRef(process.env.ASF_WORKING_COMMENT ?? ""),
  };
}

/** ASF's own repo and a client for it, with the job's GITHUB_TOKEN: it reads, starts and cancels the runs. */
export function connectAsf(): Asf {
  return {
    gh: connect({ apiUrl: apiUrl(), token: required("ASF_ACTIONS_TOKEN") }),
    repo: required("GITHUB_REPOSITORY"),
  };
}

/**
 * The end step's waits before each new try of routing that failed, in ms, from
 * ASF_ROUTE_RETRY_MS (`5000,10000`); undefined, for the default, when it isn't set. Tests set
 * it short.
 */
export function routeRetryDelays(): number[] | undefined {
  const value = process.env.ASF_ROUTE_RETRY_MS;
  return value ? value.split(",").map(Number) : undefined;
}

/**
 * The wait between two reads, in ms, from `variable`: ASF_CANARY_POLL_MS for the canary,
 * ASF_LIVE_TEST_POLL_MS for the live test. Undefined, for the default, when it isn't set. Tests
 * set it short.
 */
export function pollMs(variable: string): number | undefined {
  const value = process.env[variable];
  return value ? Number(value) : undefined;
}

const isEffort = (level: string): level is Effort => ["low", "medium", "high"].includes(level);

/**
 * The agent the run uses (ASF_AGENT, Claude by default), its model, and its effort (ASF_EFFORT:
 * medium when it's unset or not one of low, medium and high).
 */
export function readAgent(): { agent: AgentName; model: string; effort: Effort } {
  // A workflow passes an unset variable as an empty string.
  const set = (name: string) => (process.env[name] === "" ? undefined : process.env[name]);
  const level = set("ASF_EFFORT") ?? "medium";
  const effort = isEffort(level) ? level : "medium";
  const agent = set("ASF_AGENT") ?? "claude";
  if (agent === "claude") return { agent, model: required("ASF_MODEL"), effort };
  // auto lets Copilot pick the model.
  if (agent === "copilot") return { agent, model: set("ASF_COPILOT_MODEL") ?? "auto", effort };
  throw new Error(`ASF_AGENT must be claude or copilot, not '${agent}'.`);
}

/** Files that pass state between the steps of one job. */
export function stepFiles() {
  const temp = required("RUNNER_TEMP");
  return {
    checkout: join(temp, "target"),
    stateFile: join(temp, "asf-state.json"),
    resultFile: join(temp, "asf-result"),
    /** What a task's preparation collects for its agent (lib/prepare.ts). */
    inputs: join(temp, "inputs"),
    logFile: join(required("GITHUB_WORKSPACE"), ".sandcastle/logs/run.log"),
    /** The agent's MCP config, with the run's ASF tool server (lib/tools/config.ts). */
    mcpConfig: join(temp, "asf-mcp.json"),
    /** What the tool server knows of the run, its journal of writes, and the mark of a failed write. */
    toolsScope: join(temp, "asf-tools.json"),
    toolsJournal: join(temp, "asf-tools-journal.jsonl"),
    toolsFailed: join(temp, "asf-tools-failed"),
  };
}

/** Connects as the App, with a fresh installation token for the run's target repo. */
export function connectFromEnv(run: Run) {
  return connectAsApp({
    apiUrl: apiUrl(),
    clientId: required("ASF_APP_CLIENT_ID"),
    privateKey: required("ASF_APP_PRIVATE_KEY"),
    repo: run.subject.repo,
  });
}

export { apiUrl };

/** A fresh installation token for `repo` (owner/name), with only `permissions`. */
export async function mintToken(repo: string, permissions: Permissions): Promise<string> {
  const { token } = await connectAsApp({
    apiUrl: apiUrl(),
    clientId: required("ASF_APP_CLIENT_ID"),
    privateKey: required("ASF_APP_PRIVATE_KEY"),
    repo: parseRepo(repo),
    permissions,
  });
  return token;
}

/**
 * The factory's own ticket tracker, the GitHub Issues of asf-demo (`repo`, owner/name), with a
 * fresh token with only `permissions`: a retro's factory tickets go there.
 */
export async function connectFactoryTracker(repo: string, permissions: Permissions): Promise<TrackerOf> {
  const gh = connect({ apiUrl: apiUrl(), token: await mintToken(repo, permissions) });
  return { tracker: githubIssues(gh), repo: parseRepo(repo) };
}

/** Makes a value available to the job's later steps as an environment variable, masked in logs. */
export async function exportSecret(name: string, value: string): Promise<void> {
  const file = process.env.GITHUB_ENV;
  if (!file) return;
  mask(value);
  await appendFile(file, `${name}=${value}\n`);
}

/** Masks a secret in the job's logs. */
export const mask = (value: string): void => {
  console.log(`::add-mask::${value}`);
};
