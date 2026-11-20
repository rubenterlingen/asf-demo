// Step 5 of the composite action: the task's prompt, through Sandcastle, in the target checkout.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseAgent, runTask } from "../lib/agent.ts";
import { ASF_ROOT, readRun, required, stepFiles } from "../lib/env.ts";
import { renderChanges } from "../lib/marker.ts";
import { readState } from "../lib/status.ts";
import { repoPath } from "../lib/subject.ts";

const run = readRun();
const { checkout, logFile, resultFile, stateFile } = stepFiles();
const state = await readState(stateFile);
if (!state) throw new Error("No state from begin: run runner/bin/begin.ts first.");

// A cancelled job sends SIGINT, then SIGTERM. Record why the run ended, ask Sandcastle to stop,
// and exit after a grace period: noSandbox() waits for the agent to exit by itself.
const GRACE_MS = 2000;
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    writeFileSync(resultFile, "cancelled");
    controller.abort(new Error(`Received ${signal}`));
    setTimeout(() => process.exit(1), GRACE_MS).unref();
  });
}

const agent = parseAgent(process.env.ASF_AGENT);
const { result, message } = await runTask({
  agent,
  name: run.task,
  promptFile: resolve(ASF_ROOT, required("ASF_PROMPT_FILE")),
  promptArgs: {
    ...(JSON.parse(process.env.ASF_PROMPT_ARGS ?? "{}") as Record<string, string>),
    REPO: repoPath(run.subject.repo),
    NUMBER: String(run.subject.number),
    KIND: state.kind,
    CHANGES: renderChanges(state.changes),
  },
  model: required(agent === "copilot" ? "ASF_COPILOT_MODEL" : "ASF_MODEL"),
  maxIterations: Number(required("ASF_MAX_ITERATIONS")),
  checkout,
  logFile,
  signal: controller.signal,
});

if (message) console.error(message);
if (!controller.signal.aborted) writeFileSync(resultFile, result);
process.exitCode = result === "success" ? 0 : 1;
