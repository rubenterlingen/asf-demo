// The runner: does a run's tasks one after the other, in one job. Each task is a fresh CLI call
// with its own prompt and its own factory tool server, whose scope carries what the run as a whole
// knows. After each task, the run goes on with the next (lib/runs.ts nextStep) or ends; new human
// input is read at each task boundary. Host-agnostic: the entry point hands it its clients, its
// files and how to mint tokens.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentName, Effort } from "./agent.ts";
import { runTask } from "./agent.ts";
import {
  beginTask,
  deliver,
  endTask,
  fallbackReply,
  READ_MARGIN_MS,
  readState,
  runName,
  showWorking,
  taskTag,
  writeState,
  type BaseContext,
  type Result,
  type Run,
  type RunState,
  unansweredPr,
} from "./base.ts";
import { renderConversation } from "./conversation.ts";
import { issueRef, type FactoryRepo, type GitHub, type Permissions } from "./github.ts";
import { changesSince, renderChanges } from "./input.ts";
import { prepareTask } from "./prepare.ts";
import { handledBefore } from "./reply.ts";
import { describeStep, nextStep, staysInRun, type Outcome, type Step } from "./runs.ts";
import { runSetup, skipSetup } from "./setup.ts";
import { repoPath, subjectName, type SubjectRef } from "./subject.ts";
import {
  limitsOf,
  mustReply,
  replyMark,
  runsSetup,
  showsConversation,
  toolsOf,
  type TaskName,
} from "./tasks.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN, toolSecrets, writeToolServer } from "./tools/config.ts";
import { handOffs, readJournal, stagedPr } from "./tools/journal.ts";
import { prNamingText, type Trackers } from "./trackers.ts";
import { setAgentToken } from "./workspace.ts";

/** The files of a run on its runner: per task, a journal, a mark of a failed write and inputs. */
export type RunFiles = {
  checkout: string;
  stateFile: string;
  logFile: string;
  mcpConfig: string;
  toolsScope: string;
  /** The folder for each task's own files. */
  temp: string;
};

export type RunnerContext = BaseContext & {
  run: Run;
  files: RunFiles;
  /** Where the factory's runs are, and their logs; and the factory's own repo, owner/name. */
  runs: FactoryRepo;
  own: string;
  agent: { agent: AgentName; model: string; effort: Effort };
  apiUrl: string;
  serverUrl: string;
  /** The asf-demo checkout: the prompts. */
  factoryRoot: string;
  home: string;
  /** A fresh installation token for `repo` with only `permissions`. */
  mint: (repo: string, permissions: Permissions) => Promise<string>;
  /**
   * The App's client, its full token and the ticket trackers, fresh: a run outlasts an
   * installation token's hour, so each task gets its own.
   */
  connect: () => Promise<{ gh: GitHub; token: string; trackers: Trackers }>;
  /** The secrets the runner holds, which no commit it pushes may hold. */
  secrets: string[];
  /** The environment a target's `factory:setup` gets, before its secrets come off. */
  env: NodeJS.ProcessEnv;
  /** Stops the task at work, as a cancelled job does. */
  signal: AbortSignal;
  /** A shorter time limit for every task, in minutes, as for a quick check; none by default. */
  agentMinutes?: number;
};

/** How long a stopped agent gets to exit before the run goes on without it. */
const GRACE_MS = 2000;

/** A task's own files, by its place in the run. */
const taskFiles = (files: RunFiles, index: number) => ({
  journal: join(files.temp, `factory-tools-journal-${String(index)}.jsonl`),
  failed: join(files.temp, `factory-tools-failed-${String(index)}`),
  inputs: join(files.temp, `inputs-${String(index)}`),
});

/**
 * Runs the run's tasks from the state Begin wrote, until the run ends, reaches a limit or a task
 * fails; the state then says which, for the run's end step, and so does what it returns.
 */
export async function runTasks(ctx: RunnerContext): Promise<RunState["end"]> {
  const state = await readState(ctx.stateFile);
  if (!state) return undefined;
  const save = () => writeState(ctx.stateFile, state);
  for (let index = state.done.length; state.current; index++) {
    const step = state.current;
    console.log(`Task ${String(index + 1)}: ${describeStep(step)}.`);
    let result: Result;
    let outcome: Outcome | undefined;
    let why: string | undefined;
    let fresh = ctx;
    try {
      const { gh, token, trackers } = await ctx.connect();
      fresh = { ...ctx, gh, trackers };
      ({ result, outcome, why } = await doTask(fresh, token, state, step, index));
    } catch (error) {
      console.error(error);
      result = ctx.signal.aborted ? "cancelled" : "failed";
      why = error instanceof Error ? error.message : String(error);
    }
    if (result !== "success" || !outcome) {
      const ended = `${describeStep(step)} ended as ${result}`;
      state.end = { kind: "failed", result, why: why ? `${ended}: ${why}` : ended };
      await save();
      return state.end;
    }
    const next = nextStep(ctx.run.subject, state.done, outcome, {
      unhandled: await (
        state.kind === "ticket" ? unansweredPr(fresh, ctx.run, state.branch) : Promise.resolve(undefined)
      ).catch((error: unknown) => {
        console.error("The PR's input is unknown:", error);
        return undefined;
      }),
      elapsedMs: Date.now() - state.startedAt,
    });
    if ("step" in next) {
      state.current = next.step;
      state.checklist.steps.push({ task: next.step.task, key: next.step.subject.key });
    } else {
      delete state.current;
      state.end = "limit" in next ? { kind: "limit", why: next.limit } : { kind: "done" };
    }
    await save();
  }
  return state.end;
}

/** Runs one task: its label and checklist, its inputs, its tool server, its agent, its delivery. */
async function doTask(
  ctx: RunnerContext,
  token: string,
  state: RunState,
  step: Step,
  index: number,
): Promise<{ result: Result; outcome?: Outcome; why?: string }> {
  const { run, files } = ctx;
  const own = taskFiles(files, index);
  await beginTask(ctx, run, state, step);
  const tracker = ctx.trackers.of(step.subject);
  const view = await tracker.read(step.subject);
  const startedAt = new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString();
  const promptArgs = {
    REPO: repoPath(step.subject.repo),
    NUMBER: step.subject.key,
    SUBJECT: subjectName(step.subject.key),
    KIND: view.kind,
    // How the PR names the ticket, as its tracker links them (lib/trackers.ts prNaming).
    ...(view.kind === "ticket" ? { PR_NAMING: prNamingText(step.subject) } : {}),
    CHANGES: renderChanges(changesSince(handledBefore(view), view.snapshot)),
    ...(showsConversation(step.task)
      ? { CONVERSATION: renderConversation(view.conversation, view.kind, step.subject.key) }
      : {}),
    ...(await prepareTask(step.task, {
      gh: ctx.gh,
      trackers: ctx.trackers,
      runs: ctx.runs,
      own: ctx.own,
      subject: step.subject,
      view,
      dir: own.inputs,
    })),
  };

  // A setup that fails fails the task: the agent never starts.
  if (runsSetup(step.task) && !state.setupRan) {
    await runSetup(files.checkout, files.logFile, ctx.env);
    state.setupRan = true;
  } else if (!runsSetup(step.task)) {
    await skipSetup(step.task, files.logFile);
  }

  // Each task's tokens are its own and fresh: a run outlasts an installation token's hour.
  const repo = repoPath(step.subject.repo);
  const gitToken = await ctx.mint(repo, { contents: "read" });
  await setAgentToken(ctx.home, ctx.serverUrl, gitToken);
  const toolsToken = await ctx.mint(repo, TOOLS_TOKEN);
  // A retro files its factory tickets in the factory's own repo: only its server gets a token there.
  const filesFactoryTickets = toolsOf(step.task).includes("file_retro_ticket");
  const factoryToken = filesFactoryTickets ? await ctx.mint(ctx.own, FACTORY_TOKEN) : undefined;
  const runLogs = join(own.inputs, "logs");
  const tag = taskTag(run, step.task, startedAt, replyMark(step.task));
  await writeToolServer({
    scope: {
      task: step.task,
      run: {
        subject: run.subject,
        first: index === 0 && state.done.length === 0,
        done: state.done.map((d) => ({
          task: d.task,
          key: d.subject.key,
          ...(d.pushed ? { pushed: true } : {}),
        })),
        retroTickets: state.retroTickets,
      },
      runName: runName(run),
      subject: step.subject,
      apiUrl: ctx.apiUrl,
      serverUrl: ctx.serverUrl,
      replyTag: tag,
      ...(state.workingComment === undefined ? {} : { workingComment: { id: state.workingComment } }),
      branch: state.branch,
      ...(view.kind === "pr" ? { head: (await ctx.gh.pull(issueRef(step.subject))).headOid } : {}),
      runLog: files.logFile,
      journal: own.journal,
      failFile: own.failed,
      ...(existsSync(runLogs) ? { runLogs } : {}),
      ...(factoryToken ? { factory: ctx.own } : {}),
    },
    scopeFile: files.toolsScope,
    configFile: files.mcpConfig,
    token: toolsToken,
    ...(factoryToken ? { factoryToken } : {}),
    secrets: [gitToken],
    env: ctx.env,
  });

  const result = await runAgent(ctx, step, promptArgs);
  if (result !== "success") return { result };
  const refused = existsSync(own.failed);
  const journal = readJournal(own.journal);
  if (refused) return { result: "failed", why: readFileSync(own.failed, "utf8").trim() };
  // A task that signalled completion without the reply its prompt asks for hasn't done its work:
  // it fails, so the fallback's "I've finished …" never hides it.
  const replied = journal.some((d) => d.tool === "reply" || d.tool === "submit_review");
  if (mustReply(step.task) && !replied) {
    return { result: "failed", why: `${step.task} wrote no reply, which its prompt asks for.` };
  }
  const delivered = await deliver(
    step,
    state,
    {
      gh: ctx.gh,
      trackers: ctx.trackers,
      workspace: {
        checkout: files.checkout,
        serverUrl: ctx.serverUrl,
        token,
        home: ctx.home,
        secrets: [token, ...ctx.secrets, ...toolSecrets(files.mcpConfig)],
      },
    },
    tag,
    stagedPr(own.journal),
  );
  const prLine = delivered.pushed && delivered.pr !== undefined && step.task === "implement";
  if (!replied && !prLine)
    await tracker.comment(step.subject, `${fallbackReply(step.task, "success", 1)}\n\n${tag}`);

  await endTask(ctx, run, state, step);
  state.done.push({ ...step, ...(delivered.pushed ? { pushed: true } : {}) });
  state.retroTickets += journal.filter((d) => d.tool === "file_retro_ticket").length;
  let handOff: Step | undefined;
  for (const { task, on } of handOffs(own.journal)) {
    const target: SubjectRef = on ? { repo: step.subject.repo, key: on } : step.subject;
    const next = { task: task as TaskName, subject: target };
    if (staysInRun(run.subject, step.subject, next)) handOff = next;
    else state.starts.push(target);
  }
  await showWorking(ctx, run, state, "Thinking…");
  return {
    result: "success",
    outcome: {
      ...(handOff ? { handOff } : {}),
      pushed: delivered.pushed,
      ...(delivered.pr ? { pr: delivered.pr } : {}),
    },
  };
}

/**
 * Runs the task's agent, stopped by the job's cancellation or at the end of the task's own time.
 * A task's time ends inside the run's: it never starts past it (lib/runs.ts nextStep).
 */
async function runAgent(ctx: RunnerContext, step: Step, promptArgs: Record<string, string>): Promise<Result> {
  const own = limitsOf(step.task);
  const { iterations } = own;
  const minutes = ctx.agentMinutes ? Math.min(ctx.agentMinutes, own.minutes) : own.minutes;
  const controller = new AbortController();
  const outOfTime = new Error(`Ran out of its ${String(minutes)} minutes`);
  const timer = setTimeout(() => {
    controller.abort(outOfTime);
  }, minutes * 60_000);
  timer.unref();
  const stop = () => {
    controller.abort(ctx.signal.reason);
  };
  ctx.signal.addEventListener("abort", stop);
  // Sandcastle waits for a stopped agent to exit by itself: past a grace period, the run goes on
  // without it, and the job's end ends what's left.
  const given = new Promise<{ result: Result; message?: string }>((done) => {
    controller.signal.addEventListener("abort", () => {
      setTimeout(() => {
        done({ result: "cancelled", message: "The agent didn't stop: left behind." });
      }, GRACE_MS).unref();
    });
  });
  try {
    const { result, message } = await Promise.race([
      given,
      runTask({
        ...ctx.agent,
        name: step.task,
        promptFile: resolve(ctx.factoryRoot, "runner/tasks", step.task, "prompt.md"),
        promptArgs,
        maxIterations: iterations,
        checkout: ctx.files.checkout,
        logFile: ctx.files.logFile,
        mcpConfig: ctx.files.mcpConfig,
        signal: controller.signal,
      }),
    ]);
    if (message) console.error(message);
    if (result === "cancelled") return controller.signal.reason === outOfTime ? "timeout" : "cancelled";
    return result;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", stop);
  }
}
