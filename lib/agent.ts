// Runs a task's prompt through Sandcastle and Claude Code, in the target checkout.
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { claudeCode, copilot, run } from "@ai-hero/sandcastle";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import type { Result } from "./status.ts";

/** The CLI a task runs on: Claude Code, or GitHub Copilot CLI. */
export type AgentName = "claude" | "copilot";

export const parseAgent = (text: string | undefined): AgentName => {
  if (!text || text === "claude") return "claude";
  if (text === "copilot") return "copilot";
  throw new Error(`ASF_AGENT must be claude or copilot, not '${text}'.`);
};

export type Task = {
  agent: AgentName;
  name: string;
  /** An absolute path: Sandcastle resolves a relative one against process.cwd(). */
  promptFile: string;
  promptArgs: Record<string, string>;
  model: string;
  maxIterations: number;
  checkout: string;
  logFile: string;
  signal: AbortSignal;
};

/** Succeeds only when the agent emits the completion signal within `maxIterations`. */
export async function runTask(task: Task): Promise<{ result: Result; message?: string }> {
  await mkdir(dirname(task.logFile), { recursive: true });
  try {
    const outcome = await run({
      name: task.name,
      agent:
        task.agent === "copilot" ? copilot(task.model, { captureSessions: false }) : claudeCode(task.model),
      sandbox: noSandbox(),
      cwd: task.checkout,
      promptFile: task.promptFile,
      promptArgs: task.promptArgs,
      maxIterations: task.maxIterations,
      logging: { type: "file", path: task.logFile },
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
  }
}
