// Runs a task's prompt through Sandcastle, on Claude Code or GitHub Copilot CLI, in the target checkout.
import { readFile } from "node:fs/promises";
import { claudeCode, copilot, run } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import type { Result } from "./base.ts";
import { openRunLog } from "./run-log.ts";

/** The CLI a task runs on: Claude Code, or GitHub Copilot CLI. */
export type AgentName = "claude" | "copilot";

/** How hard the agent thinks: a level both CLIs take. */
export type Effort = "low" | "medium" | "high";

export type Task = {
  agent: AgentName;
  name: string;
  /** An absolute path: Sandcastle resolves a relative one against process.cwd(). */
  promptFile: string;
  /** The `{{KEY}}` values on offer: the prompt gets only those its template references. */
  promptArgs: Record<string, string>;
  model: string;
  effort: Effort;
  maxIterations: number;
  checkout: string;
  /** The run log: Sandcastle's lines and the agent's `gh` calls, each with its time (lib/run-log.ts). */
  logFile: string;
  signal: AbortSignal;
};

/** Sandcastle's placeholder: `{{KEY}}`, with optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The arguments `prompt` references, so Sandcastle warns of none it was given and left unused. */
function referencedArgs(prompt: string, args: Record<string, string>): Record<string, string> {
  const keys = new Set([...prompt.matchAll(PLACEHOLDER)].map(([, key]) => key));
  return Object.fromEntries(Object.entries(args).filter(([key]) => keys.has(key)));
}

/**
 * Copilot CLI with `--allow-all-paths`: Sandcastle passes only `--allow-all-tools`, so a
 * non-interactive Copilot is denied every file outside the checkout, as the retro's inputs and
 * the skills in its home folder. Sandcastle takes no extra arguments, so this appends the flag to
 * the command it builds. The runner is exposed until the sandbox (#74): docs/adr/0001.
 */
function copilotAnyPath(model: string, effort: Effort): ReturnType<typeof copilot> {
  const agent = copilot(model, { captureSessions: false, effort });
  return {
    ...agent,
    buildPrintCommand: (options) => {
      const built = agent.buildPrintCommand(options);
      return { ...built, command: `${built.command} --allow-all-paths` };
    },
  };
}

/** Succeeds only when the agent emits the completion signal within `maxIterations`. */
export async function runTask(task: Task): Promise<{ result: Result; message?: string }> {
  const log = openRunLog(task.logFile);
  try {
    const outcome = await run({
      name: task.name,
      agent:
        task.agent === "copilot"
          ? copilotAnyPath(task.model, task.effort)
          : claudeCode(task.model, { effort: task.effort }),
      sandbox: noSandbox({ env: log.env }),
      cwd: task.checkout,
      promptFile: task.promptFile,
      promptArgs: referencedArgs(await readFile(task.promptFile, "utf8"), task.promptArgs),
      maxIterations: task.maxIterations,
      logging: { type: "file", path: log.sandcastleLog },
      signal: task.signal,
    });
    if (outcome.completionSignal !== undefined) return { result: "success" };
    return {
      result: "failed",
      message: `The agent never emitted the completion signal (${String(outcome.iterations.length)} iterations).`,
    };
  } catch (error) {
    if (task.signal.aborted) return { result: "cancelled" };
    return { result: "failed", message: String(error) };
  } finally {
    log.close();
  }
}
