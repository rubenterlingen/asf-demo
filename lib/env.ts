// Reads the job's environment, as the composite action sets it. Only the entry points use this.
import { join, resolve } from "node:path";
import type { Run } from "./status.ts";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** The asf-demo checkout this code runs from. */
export const ASF_ROOT = resolve(import.meta.dirname, "..");

export function readRun(): Run {
  const interruptible = required("ASF_INTERRUPTIBLE");
  if (interruptible !== "true" && interruptible !== "false") {
    throw new Error(`ASF_INTERRUPTIBLE must be true or false, not '${interruptible}'.`);
  }
  const repo = required("ASF_REPO");
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new Error(`ASF_REPO must be owner/name, not '${repo}'.`);
  const runId = required("GITHUB_RUN_ID");
  return {
    task: required("ASF_TASK"),
    repo,
    number: Number(required("ASF_NUMBER")),
    interruptible: interruptible === "true",
    runId,
    runUrl: `${required("GITHUB_SERVER_URL")}/${required("GITHUB_REPOSITORY")}/actions/runs/${runId}`,
  };
}

/** Files that pass state between the steps of one job. */
export function paths() {
  const temp = required("RUNNER_TEMP");
  return {
    checkout: join(temp, "target"),
    stateFile: join(temp, "asf-state.json"),
    resultFile: join(temp, "asf-result"),
    logFile: join(required("GITHUB_WORKSPACE"), ".sandcastle/logs/run.log"),
  };
}

export const apiUrl = () => process.env.GITHUB_API_URL ?? "https://api.github.com";
