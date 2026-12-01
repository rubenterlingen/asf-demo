// Runs a task's prompt through Sandcastle, on Claude Code or GitHub Copilot CLI, in the target checkout.
import { readFile } from "node:fs/promises";
import { claudeCode, copilot, Output, run } from "@ai-hero/sandcastle";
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
  /** The run log: Sandcastle's lines and the tool server's, each with its time (lib/run-log.ts). */
  logFile: string;
  /** The MCP config that starts the run's factory tool server (lib/tools/config.ts). */
  mcpConfig: string;
  signal: AbortSignal;
};

/** Sandcastle's placeholder: `{{KEY}}`, with optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The arguments `prompt` references, so Sandcastle warns of none it was given and left unused. */
function referencedArgs(prompt: string, args: Record<string, string>): Record<string, string> {
  const keys = new Set([...prompt.matchAll(PLACEHOLDER)].map(([, key]) => key));
  return Object.fromEntries(Object.entries(args).filter(([key]) => keys.has(key)));
}

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/** An agent whose command Sandcastle builds, with `flags` after it: Sandcastle takes no extra arguments. */
function withFlags<T extends { buildPrintCommand: (options: never) => { command: string } }>(
  agent: T,
  flags: string,
): T {
  return {
    ...agent,
    buildPrintCommand: (options: never) => {
      const built = agent.buildPrintCommand(options);
      return { ...built, command: `${built.command} ${flags}` };
    },
  };
}

/**
 * Copilot CLI with the run's factory tool server, and `--allow-all-paths`: Sandcastle passes only
 * `--allow-all-tools`, which covers MCP tools, so a non-interactive Copilot is denied every file
 * outside the checkout, as the retro's inputs and the skills in its home folder. The runner is
 * exposed until the sandbox (#74): docs/adr/0001. `--disable-builtin-mcps` keeps Copilot's own
 * GitHub servers, which carry its login, off; the target repo's own servers still load, as
 * `--strict-mcp-config` isn't passed. A server of the target's named `factory` loses to ours: Copilot
 * takes `--additional-mcp-config` over the user's and the workspace's config.
 */
const copilotWithTools = (model: string, effort: Effort, mcpConfig: string) =>
  withFlags(
    copilot(model, { captureSessions: false, effort }),
    `--allow-all-paths --additional-mcp-config ${quote(`@${mcpConfig}`)} --disable-builtin-mcps`,
  );

/**
 * Claude Code with the run's factory tool server, beside the target repo's own servers. A server of
 * the target's named `factory` loses to ours: Claude Code takes `--mcp-config` over a project's
 * `.mcp.json`.
 */
const claudeWithTools = (model: string, effort: Effort, mcpConfig: string) =>
  withFlags(claudeCode(model, { effort }), `--mcp-config ${quote(mcpConfig)}`);

/** Succeeds only when the agent emits the completion signal within `maxIterations`. */
export async function runTask(task: Task): Promise<{ result: Result; message?: string }> {
  const log = openRunLog(task.logFile);
  try {
    const outcome = await run({
      name: task.name,
      agent:
        task.agent === "copilot"
          ? copilotWithTools(task.model, task.effort, task.mcpConfig)
          : claudeWithTools(task.model, task.effort, task.mcpConfig),
      sandbox: noSandbox(),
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

/** A short call that answers with one word in an XML tag: the agent, its prompt and where it runs. */
export type Question = Pick<
  Task,
  "agent" | "name" | "promptFile" | "promptArgs" | "model" | "checkout" | "logFile" | "signal"
> & {
  /** The tag the answer comes in, which the prompt names. */
  tag: string;
};

/**
 * Asks the agent one short question, with no factory tools and a low effort: what it printed in
 * `question.tag`, or undefined when it printed none, failed or was stopped.
 */
export async function ask(question: Question): Promise<string | undefined> {
  const log = openRunLog(question.logFile);
  try {
    const outcome = await run({
      name: question.name,
      agent:
        question.agent === "copilot"
          ? copilot(question.model, { captureSessions: false, effort: "low" })
          : claudeCode(question.model, { effort: "low" }),
      sandbox: noSandbox(),
      cwd: question.checkout,
      promptFile: question.promptFile,
      promptArgs: referencedArgs(await readFile(question.promptFile, "utf8"), question.promptArgs),
      maxIterations: 1,
      logging: { type: "file", path: log.sandcastleLog },
      signal: question.signal,
      output: Output.string({ tag: question.tag }),
    });
    return outcome.output;
  } catch (error) {
    if (!question.signal.aborted) console.error(`${question.name} failed:`, error);
    return undefined;
  } finally {
    log.close();
  }
}
