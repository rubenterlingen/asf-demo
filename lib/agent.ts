// Runs a task's prompt through Sandcastle, on Claude Code or GitHub Copilot CLI, in the target
// checkout, with the run's factory tools; or asks one short question with no tools at all. What is
// particular to each CLI, its flags and its MCP config, lives here alone.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
  /** The MCP config that names the run's factory tool server (lib/tools/config.ts). */
  mcpConfig: string;
  /** The agent's home folder, where its CLI keeps its sessions. */
  home: string;
  /** The session of the same task's earlier run, which this run carries on (Q229); none starts afresh. */
  resume?: string;
  signal: AbortSignal;
  /**
   * How the CLI's command runs as the agent's own OS user (lib/agent-user.ts), keeping only the
   * variables named; none runs it as the runner.
   */
  as?: RunAs;
};

/** Wraps a shell command so it runs as another user, with only the variables in `keep` of the runner's. */
export type RunAs = (command: string, keep: readonly string[]) => string;

/** The variables each CLI logs in with: all of the runner's environment the agent's user gets. */
const LOGIN: Record<AgentName, readonly string[]> = {
  claude: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  copilot: ["COPILOT_GITHUB_TOKEN"],
};

/** Sandcastle's placeholder: `{{KEY}}`, with optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The arguments `prompt` references, so Sandcastle warns of none it was given and left unused. */
function referencedArgs(prompt: string, args: Record<string, string>): Record<string, string> {
  const keys = new Set([...prompt.matchAll(PLACEHOLDER)].map(([, key]) => key));
  return Object.fromEntries(Object.entries(args).filter(([key]) => keys.has(key)));
}

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * An agent whose command Sandcastle builds, with `flags` after it, as Sandcastle takes no extra
 * arguments; run `as` the agent's own user when given.
 */
function withFlags<T extends { buildPrintCommand: (options: never) => { command: string } }>(
  agent: T,
  flags: string,
  as?: { run: RunAs; name: AgentName },
): T {
  return {
    ...agent,
    buildPrintCommand: (options: never) => {
      const built = agent.buildPrintCommand(options);
      const command = flags ? `${built.command} ${flags}` : built.command;
      return { ...built, command: as ? as.run(command, LOGIN[as.name]) : command };
    },
  };
}

/**
 * The CLI as Sandcastle runs it, with `flags`, as the agent's own user when `as` is given, finding
 * its sessions in `home`, the agent's home, for a resume.
 */
const cli = (agent: AgentName, model: string, effort: Effort, flags: string, home: string, as?: RunAs) => {
  const user = as ? { run: as, name: agent } : undefined;
  return agent === "copilot"
    ? withFlags(
        copilot(model, {
          captureSessions: false,
          effort,
          sessionStorage: { hostSessionsDir: join(home, ".copilot", "session-state") },
        }),
        flags,
        user,
      )
    : withFlags(
        claudeCode(model, { effort, sessionStorage: { hostProjectsDir: join(home, ".claude", "projects") } }),
        flags,
        user,
      );
};

/**
 * The entry of the run's factory tool server in the CLI's MCP config: its URL, and the run's bearer
 * in the header each request carries. Copilot CLI lists the tools it may call; `*` is all of them.
 */
export function mcpServerOf(agent: AgentName, { url, bearer }: { url: string; bearer: string }) {
  const server = { type: "http", url, headers: { Authorization: `Bearer ${bearer}` } };
  return agent === "copilot" ? { ...server, tools: ["*"] } : server;
}

/**
 * Copilot CLI's flags for the run's factory tool server, and `--allow-all-paths`: Sandcastle passes
 * only `--allow-all-tools`, which covers MCP tools, so a non-interactive Copilot is denied every file
 * outside the checkout, as the retro's inputs and the skills in its home folder. The runner is
 * exposed until the sandbox (#74): docs/adr/0001. `--disable-builtin-mcps` keeps Copilot's own
 * GitHub servers, which carry its login, off; the target repo's own servers still load, as
 * `--strict-mcp-config` isn't passed. A server of the target's named `factory` loses to ours: Copilot
 * takes `--additional-mcp-config` over the user's and the workspace's config.
 *
 * Claude Code's: the run's factory tool server beside the target repo's own servers. A server of
 * the target's named `factory` loses to ours: Claude Code takes `--mcp-config` over a project's
 * `.mcp.json`.
 */
const toolFlags = (agent: AgentName, mcpConfig: string): string =>
  agent === "copilot"
    ? `--allow-all-paths --additional-mcp-config ${quote(`@${mcpConfig}`)} --disable-builtin-mcps`
    : `--mcp-config ${quote(mcpConfig)}`;

/**
 * The flags that leave a question's CLI no tools at all: none of its own, and no MCP server, the
 * target's, the user's or the CLI's built-in ones.
 */
const NO_TOOLS: Record<AgentName, string> = {
  claude: `--tools '' --strict-mcp-config`,
  copilot: `--available-tools '' --disable-builtin-mcps`,
};

/** The session a run's agent worked in: its last iteration's, if the CLI named one. */
const sessionOf = (iterations: readonly { sessionId?: string }[]): string | undefined =>
  iterations.findLast((i) => i.sessionId)?.sessionId;

/** What a task's run of the agent came to, its session among it, and whether it resumed one. */
export type TaskOutcome = { result: Result; message?: string; session?: string; resumed: boolean };

/**
 * Succeeds only when the agent emits the completion signal within `maxIterations`: one, for a run
 * that resumes a session, as Sandcastle resumes only a run's first. It resumes `task.resume` only
 * when the CLI still has that session, as the agent's home shows before the call; otherwise it
 * starts afresh, with `maxIterations`. With the agent's session, for a later resume.
 */
export async function runTask(task: Task): Promise<TaskOutcome> {
  const log = openRunLog(task.logFile);
  const agent = cli(
    task.agent,
    task.model,
    task.effort,
    toolFlags(task.agent, task.mcpConfig),
    task.home,
    task.as,
  );
  let resumed = false;
  try {
    if (task.resume) {
      const found = await agent.sessionStorage.findByIdOnHost(task.resume);
      resumed = found.path !== undefined;
      console.log(
        resumed
          ? `Resuming ${task.name}'s session ${task.resume}.`
          : `${task.name}'s session ${task.resume} is gone: ${task.name} starts afresh.`,
      );
    }
    const outcome = await run({
      name: task.name,
      agent,
      sandbox: noSandbox(),
      cwd: task.checkout,
      promptFile: task.promptFile,
      promptArgs: referencedArgs(await readFile(task.promptFile, "utf8"), task.promptArgs),
      maxIterations: resumed ? 1 : task.maxIterations,
      ...(resumed && task.resume ? { resumeSession: task.resume } : {}),
      logging: { type: "file", path: log.sandcastleLog },
      signal: task.signal,
    });
    const session = sessionOf(outcome.iterations);
    const withSession = { ...(session ? { session } : {}), resumed };
    if (outcome.completionSignal !== undefined) return { result: "success", ...withSession };
    return {
      result: "failed",
      message: `The agent never emitted the completion signal (${String(outcome.iterations.length)} iterations).`,
      ...withSession,
    };
  } catch (error) {
    if (task.signal.aborted) return { result: "cancelled", resumed };
    return { result: "failed", message: String(error), resumed };
  } finally {
    log.close();
  }
}

/**
 * A short call that answers with one word in an XML tag: the agent, its prompt, and the folder it
 * runs in, which should hold nothing: an empty one of its own, outside any checkout.
 */
export type Question = Pick<
  Task,
  "agent" | "name" | "promptFile" | "promptArgs" | "model" | "logFile" | "signal" | "as" | "home"
> & {
  /** The tag the answer comes in, which the prompt names. */
  tag: string;
  /** Where the CLI runs: an empty folder, so no repo's instructions or MCP servers load. */
  dir: string;
};

/**
 * Asks the agent one short question, with no tools at all and a low effort: what it printed in
 * `question.tag`, or undefined when it printed none, failed or was stopped.
 */
export async function ask(question: Question): Promise<string | undefined> {
  const log = openRunLog(question.logFile);
  try {
    const outcome = await run({
      name: question.name,
      agent: cli(question.agent, question.model, "low", NO_TOOLS[question.agent], question.home, question.as),
      sandbox: noSandbox(),
      cwd: question.dir,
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
