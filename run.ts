// Runs one ASF task: the task's prompt, through Sandcastle, in the target checkout.
// The composite action in .github/actions/run sets the ASF_* variables.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { claudeCode, run } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { LOG_FILE, RESULT_FILE, type Result } from "./lib/paths.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
  return value;
}

const promptArgs = {
  ...(JSON.parse(process.env.ASF_PROMPT_ARGS || "{}") as Record<string, string>),
  REPO: required("ASF_REPO"),
  NUMBER: required("ASF_NUMBER"),
  KIND: required("ASF_KIND"),
};

let result = "failed" as Result; // widened: the signal handlers change it
const writeResult = () => writeFileSync(RESULT_FILE, result);

// A cancelled job sends SIGINT, then SIGTERM: record why the run ended before it's killed.
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    result = "cancelled";
    writeResult();
    controller.abort(new Error(`Received ${signal}`));
  });
}

mkdirSync(dirname(LOG_FILE), { recursive: true });

try {
  const outcome = await run({
    name: process.env.ASF_TASK,
    agent: claudeCode(process.env.ASF_MODEL || "claude-opus-5-5"),
    sandbox: noSandbox(),
    cwd: required("ASF_TARGET_DIR"),
    // Sandcastle resolves promptFile against process.cwd(), so make it absolute.
    promptFile: resolve(import.meta.dirname, required("ASF_PROMPT_FILE")),
    promptArgs,
    maxIterations: 3,
    logging: { type: "file", path: LOG_FILE },
    signal: controller.signal,
  });
  if (outcome.completionSignal === undefined) {
    console.error(`The agent never emitted the completion signal (${outcome.iterations.length} iterations).`);
  } else {
    result = "success";
  }
} catch (error) {
  if (result !== "cancelled") console.error(error);
}

writeResult();
process.exit(result === "success" ? 0 : 1);
