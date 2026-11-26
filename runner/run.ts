// Step 5 of the composite action: the task's prompt, through Sandcastle, in the target checkout.
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { runTask } from "../lib/agent.ts";
import { ASF_ROOT, readAgent, readRun, required, stepFiles } from "../lib/env.ts";
import { renderChanges } from "../lib/input.ts";
import { readState, runTag } from "../lib/base.ts";
import { repoPath, subjectName } from "../lib/subject.ts";
import { prNamingText } from "../lib/trackers.ts";
import { handsOff, replyMark } from "../lib/tasks.ts";

const run = readRun();
const { checkout, logFile, resultFile, stateFile, mcpConfig } = stepFiles();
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
// The agent's own time limit, counted from the job's start, inside the job's timeout: a run that
// runs out of it is retried, unlike a job cancelled by hand or at the job's timeout. A slow setup
// leaves the agent less of it, not the job's timeout first.
const minutes = Number(process.env.ASF_AGENT_MINUTES) || 0;
if (minutes > 0) {
  const jobStarted = Number(process.env.ASF_JOB_STARTED) || Date.now();
  setTimeout(
    () => {
      writeFileSync(resultFile, "timeout");
      controller.abort(new Error(`Ran out of its ${String(minutes)} minutes`));
      setTimeout(() => process.exit(1), GRACE_MS).unref();
    },
    Math.max(0, jobStarted + minutes * 60_000 - Date.now()),
  ).unref();
}

/**
 * The task's prompt, with what a retry's earlier tries already did before it, in a copy of its
 * own; the prompt itself when there is nothing to add.
 */
async function withEarlier(promptFile: string, earlier: string | undefined): Promise<string> {
  if (!earlier) return promptFile;
  const file = join(dirname(stateFile), "asf-prompt.md");
  await writeFile(file, `${earlier}\n\n${await readFile(promptFile, "utf8")}`);
  return file;
}

const { agent, model, effort } = readAgent();
const { result, message } = await runTask({
  agent,
  name: run.task,
  promptFile: await withEarlier(resolve(ASF_ROOT, required("ASF_PROMPT_FILE")), state.earlier),
  promptArgs: {
    ...(JSON.parse(process.env.ASF_PROMPT_ARGS ?? "{}") as Record<string, string>),
    REPO: repoPath(run.subject.repo),
    NUMBER: run.subject.key,
    SUBJECT: subjectName(run.subject.key),
    // How the PR names the ticket, as its tracker links them (lib/trackers.ts prNaming).
    ...(state.kind === "ticket" ? { PR_NAMING: prNamingText(run.subject) } : {}),
    KIND: state.kind,
    CHANGES: renderChanges(state.changes),
    ...(state.conversation === undefined ? {} : { CONVERSATION: state.conversation }),
    REPLY_TAG: runTag(run, state, replyMark(run.task)),
    // Triage's own: the tasks at work beside it.
    ...(handsOff(run.task)
      ? {
          RUNNING:
            state.running === undefined
              ? "Unknown."
              : state.running.length
                ? `${state.running.join(", ")}.`
                : "None.",
        }
      : {}),
    // The task's own preparation's (lib/prepare.ts).
    ...state.promptArgs,
  },
  model,
  effort,
  maxIterations: Number(required("ASF_MAX_ITERATIONS")),
  checkout,
  logFile,
  mcpConfig,
  signal: controller.signal,
});

if (message) console.error(message);
if (!controller.signal.aborted) writeFileSync(resultFile, result);
process.exitCode = result === "success" ? 0 : 1;
