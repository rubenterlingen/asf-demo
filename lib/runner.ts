// The runner: does a run's tasks one after the other, in one job. Each task is a CLI call with its
// own prompt, against the run's one factory tool server, which the runner starts as itself and
// hands each task's scope, carrying what the run as a whole knows (lib/tools/server.ts). The same
// task again right after itself resumes its agent's session (Q229). After each task, the run goes on with the next (lib/runs.ts nextStep) or ends; new human
// input is read at each task boundary. While a task works, the runner listens (lib/listen.ts), and
// one short agent call sorts each new entry: continue, redirect or stop (Q216). A stopped task's work
// goes to the run's `-wip` branch (Q219). After a normal end, or a limit's needs-human, the run
// listens on for a while, and new input there wakes it for its next task (Q222). The agent runs as
// its own OS user where the job has one (lib/agent-user.ts). Host-agnostic: the entry point hands it
// its clients, its files and how to mint tokens.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentName, Effort, RunAs } from "./agent.ts";
import { ask, runTask } from "./agent.ts";
import { asAgent, asAgentUser, shareWithAgentUser, stopAgentUser, type AgentUser } from "./agent-user.ts";
import {
  beginTask,
  checklistOf,
  deliver,
  endTask,
  fallbackReply,
  READ_MARGIN_MS,
  readState,
  runName,
  settleRun,
  showWorking,
  taskTag,
  wakeRun,
  writeState,
  type BaseContext,
  type Host,
  type Result,
  type Run,
  type RunState,
  prInput,
} from "./base.ts";
import { renderConversation, type ConversationEntry } from "./conversation.ts";
import { issueRef, type FactoryRepo, type GitHub, type Permissions } from "./github.ts";
import { changesSince, renderChanges } from "./input.ts";
import { prepareTask } from "./prepare.ts";
import { handledBefore } from "./reply.ts";
import { Listener, POLL_MS, type Watched } from "./listen.ts";
import {
  describeStep,
  inputStep,
  JOB_MINUTES,
  nextStep,
  redirectStep,
  sameSubject,
  staysInRun,
  stepName,
  type Next,
  type Outcome,
  type Step,
  type Verdict,
} from "./runs.ts";
import { runSetup, SETUP_SCRIPT, skipSetup } from "./setup.ts";
import { repoPath, subjectName, type SubjectRef } from "./subject.ts";
import {
  afterCloseOf,
  limitsOf,
  nameOf,
  mustReply,
  preparesCheckout,
  replyMark,
  runsSetup,
  showsConversation,
  workingText,
  type TaskName,
} from "./tasks.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN, writeMcpConfig } from "./tools/config.ts";
import { startToolServer, taskTools, type ToolHost } from "./tools/server.ts";
import { handOffs, readJournal, stagedPr } from "./tools/journal.ts";
import { prNamingText, type Trackers } from "./trackers.ts";
import { element, escapeText } from "./xml.ts";
import {
  emptyRepo,
  headOf,
  setAgentToken,
  setAsideStoppedWork,
  type Push,
  type SetAside,
  wipBranch,
} from "./workspace.ts";

/**
 * The files of a run on its runner: the runner's own, in `temp` and its clone `repo`, per task a
 * journal of its writes and a mark of a failed write; and in the agent's folder `agent` what the
 * agent works in and reads: its checkout, the MCP config and each task's inputs.
 */
export type RunFiles = {
  repo: string;
  agent: string;
  checkout: string;
  stateFile: string;
  logFile: string;
  mcpConfig: string;
  /** The runner's own folder, which the agent's user can't reach. */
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
  /** How often a working task's subjects are read, in ms: POLL_MS by default, 0 for never. */
  pollMs?: number;
  /** How long the classifier gets for one entry, in ms: CLASSIFY_MS by default. */
  classifyMs?: number;
  /** How long the run listens after it ends, in minutes, reset by each new input: 0 for never. */
  listenMinutes?: number;
  /** Starts the runs a hand-off asks for on other subjects, as the run settles (Q267); none, none start there. */
  host?: Host;
  /** The agent's own OS user; none runs the agent as the runner. */
  agentUser?: AgentUser;
};

/**
 * An entry a person wrote while a task worked that redirected or stopped the run, what it stopped,
 * and the branch the stopped task's work went to.
 */
type Heard = {
  on: Watched;
  entry: ConversationEntry;
  verdict: Exclude<Verdict, "continue">;
  stopped?: Step;
  /** Where the stopped task's work went. */
  aside?: SetAside;
};

/**
 * What the run listens with across its tasks, the redirect or stop it heard during the last, and
 * when the last task read its subject: what came after that, no task has read.
 */
type Ears = { listener: Listener; heard?: Heard; readAt?: string };

/** How long a stopped agent gets to exit before the run goes on without it. */
const GRACE_MS = 2000;

/**
 * A task's own files, by its place in the run: its journal and its failure mark, which only the
 * tool server writes, in the runner's own folder; its inputs, which the agent reads, in the agent's.
 */
const taskFiles = (files: RunFiles, index: number) => {
  const dir = join(files.temp, "factory-tasks", `task-${String(index)}`);
  return {
    dir,
    journal: join(dir, "factory-tools-journal.jsonl"),
    failed: join(dir, "factory-tools-failed"),
    inputs: join(files.agent, `inputs-${String(index)}`),
  };
};

/** When the job's time is up, in ms: the run's tasks and its listening end there, so End gets the rest. */
const jobEndsAt = (state: RunState) => state.startedAt + JOB_MINUTES * 60_000;

/**
 * Runs the run's tasks from the state Begin wrote, until the run ends, reaches a limit or a task
 * fails; the state then says which, for the run's end step, and so does what it returns.
 */
export async function runTasks(ctx: RunnerContext): Promise<RunState["end"]> {
  const state = await readState(ctx.stateFile);
  if (!state) return undefined;
  const ears: Ears = { listener: new Listener() };
  await shareRunFiles(ctx);
  // The run's one tool server, as the runner: the agent's config holds its URL and the task's
  // bearer alone, written for each task (doTask).
  const tools = await startToolServer();
  try {
    return await doTasks(ctx, state, ears, tools);
  } finally {
    await tools.stop();
  }
}

/** The run's tasks, from its current step, with the run's `tools`; what runTasks returns. */
async function doTasks(
  ctx: RunnerContext,
  state: RunState,
  ears: Ears,
  tools: ToolHost,
): Promise<RunState["end"]> {
  const save = () => writeState(ctx.stateFile, state);
  while (state.current || (await listenOn(ctx, state, ears))) {
    const step = state.current;
    if (!step) break;
    // The job's time is the end's too: past it, no task starts.
    if (Date.now() >= jobEndsAt(state)) {
      delete state.current;
      state.end = { kind: "limit", why: `the job reached its ${String(JOB_MINUTES)} minutes` };
      await save();
      break;
    }
    const index = state.done.length;
    console.log(`Task ${String(index + 1)}: ${describeStep(step)}.`);
    let result: Result;
    let outcome: Outcome | undefined;
    let why: string | undefined;
    let fresh = ctx;
    delete ears.heard;
    try {
      const { gh, token, trackers } = await ctx.connect();
      fresh = { ...ctx, gh, trackers };
      ({ result, outcome, why } = await doTask(fresh, token, state, step, index, ears, tools));
    } catch (error) {
      console.error(error);
      result = ctx.signal.aborted ? "cancelled" : "failed";
      why = error instanceof Error ? error.message : String(error);
    }
    if (result !== "success" || !outcome) {
      const ended = `${describeStep(step)} ended as ${result}`;
      const at = state.checklist.steps[state.checklist.done];
      if (at) at.end = "failed";
      state.end = { kind: "failed", result, why: why ? `${ended}: ${why}` : ended };
      await save();
      return state.end;
    }
    const elapsedMs = Date.now() - state.startedAt;
    const heard = ears.heard as Heard | undefined;
    if (heard?.verdict === "stop") {
      await stopRun(fresh, state, heard);
      delete state.current;
      state.end = { kind: "stopped" };
      await save();
      return state.end;
    }
    // Repeat limits count from where new input last woke the run.
    const done = state.done.slice(state.woke ?? 0);
    let next: Next;
    if (heard) {
      next = redirectStep(done, heard.on, interruption(ctx, heard, step), elapsedMs);
    } else {
      const pr =
        state.kind === "ticket"
          ? await prInput(fresh, ctx.run, state.branch).catch((error: unknown) => {
              console.error("The PR's input is unknown:", error);
              return {};
            })
          : {};
      next = nextStep(ctx.run.subject, done, outcome, { ...pr, elapsedMs });
    }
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

/**
 * A retro on a closed PR deletes the PR's `agent/<key>-wip` branch (Q268), where a stopped task's
 * work went; one already gone is fine, and a failure only says so: the retro has done its work. A
 * ticket that ends without a PR gets no retro, so nothing deletes its branch.
 */
async function deleteWip(ctx: RunnerContext, subject: SubjectRef): Promise<void> {
  try {
    const { headRef } = await ctx.gh.pull(issueRef(subject));
    await ctx.gh.deleteBranch(subject.repo, wipBranch(headRef, subject.key));
  } catch (error) {
    console.error("Deleting the -wip branch failed:", error);
  }
}

/** Shares the run's checkout and the agent's home with the agent's own user, when it has one: the agent works in them. */
async function shareRunFiles(ctx: RunnerContext): Promise<void> {
  if (!ctx.agentUser) return;
  await shareWithAgentUser(ctx.agentUser, [ctx.files.checkout, ctx.home]);
}

/** How a CLI runs as the agent's own user, if it has one. */
const runAs = (ctx: RunnerContext): RunAs | undefined =>
  ctx.agentUser ? asAgentUser(ctx.agentUser, ctx.home) : undefined;

/** How the runner runs a command as the agent: as its own user, if it has one. */
const asTheAgent = (ctx: RunnerContext) => asAgent(ctx.agentUser, ctx.home);

/**
 * Ends every process of the agent's own user, after its task: a stopped agent that didn't exit by
 * the end of its grace period, and what any agent left running. Nothing without one.
 */
async function stopAgent(ctx: RunnerContext): Promise<void> {
  if (!ctx.agentUser) return;
  try {
    await stopAgentUser(ctx.agentUser);
  } catch (error) {
    console.error("Stopping the agent's processes failed:", error);
  }
}

/**
 * The warm window (Q222): after a normal end, or a limit's needs-human, the run shows as ended
 * (settleRun), agent:working off and no working comment, and listens on for `listenMinutes`, never
 * past the job's time. The first new input on its subjects wakes it: true, with its next step
 * current. False when the window closes on nothing, or the run can't take the input, as past its
 * time; the input then waits for a run of its own.
 */
async function listenOn(ctx: RunnerContext, state: RunState, ears: Ears): Promise<boolean> {
  if (state.end?.kind !== "done" && state.end?.kind !== "limit") return false;
  const minutes = ctx.listenMinutes ?? 0;
  const pollMs = ctx.pollMs ?? POLL_MS;
  const closesAt = Math.min(Date.now() + minutes * 60_000, jobEndsAt(state));
  if (!minutes || !pollMs || closesAt <= Date.now() || ctx.signal.aborted) return false;
  let fresh: RunnerContext;
  try {
    const { gh, trackers } = await ctx.connect();
    fresh = { ...ctx, gh, trackers };
    for (const error of await settleRun(fresh, ctx.run, state, ctx.host)) console.error(error);
    await writeState(ctx.stateFile, state);
    const subjects = await watched(fresh, state);
    // What came after the last task read its subject is new, on a PR the run opened as on its own.
    await ears.listener.prime(subjects, fresh.trackers, ears.readAt);
    console.log(`Listening for new input until ${new Date(closesAt).toISOString()}.`);
    const on = await firstInput(fresh, ears.listener, subjects, closesAt - Date.now());
    if (!on) return false;
    const next = inputStep(on, Date.now() - state.startedAt);
    if (!("step" in next)) {
      const why = "limit" in next ? `: ${next.limit}` : "";
      console.log(`New input on ${subjectName(on.ref.key)} waits for a run of its own${why}.`);
      return false;
    }
    delete state.end;
    state.woke = state.done.length;
    state.current = next.step;
    state.checklist.steps.push({ task: next.step.task, key: next.step.subject.key });
    await wakeRun(fresh, ctx.run, state);
    await writeState(ctx.stateFile, state);
    return true;
  } catch (error) {
    console.error("Listening after the run failed:", error);
    return false;
  }
}

/** The subject of the first new input on `subjects` within `ms`, or undefined. */
async function firstInput(
  ctx: RunnerContext,
  listener: Listener,
  subjects: Watched[],
  ms: number,
): Promise<Watched | undefined> {
  let heard: (on: Watched | undefined) => void = () => undefined;
  const first = new Promise<Watched | undefined>((done) => (heard = done));
  const listening = listener.watch({
    subjects,
    trackers: ctx.trackers,
    intervalMs: ctx.pollMs ?? POLL_MS,
    hear: (on) => {
      heard(on);
      return Promise.resolve(false);
    },
  });
  const timer = setTimeout(() => {
    heard(undefined);
  }, ms);
  const cancelled = () => {
    heard(undefined);
  };
  ctx.signal.addEventListener("abort", cancelled);
  try {
    return await first;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancelled);
    await listening.stop();
  }
}

/**
 * Runs one task: its label and checklist, its inputs, its tool server, its agent, its delivery.
 * While its agent works, the runner listens to the run's subjects; a person who redirects or stops
 * the run stops the task, which then delivers nothing.
 */
async function doTask(
  ctx: RunnerContext,
  token: string,
  state: RunState,
  step: Step,
  index: number,
  ears: Ears,
  tools: ToolHost,
): Promise<{ result: Result; outcome?: Outcome; why?: string }> {
  const { run, files } = ctx;
  const own = taskFiles(files, index);
  mkdirSync(own.dir, { recursive: true });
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
    INTERRUPTED: step.interrupted ?? "None.",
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

  // factory:setup, once per job (Q223, Q227): before implement's agent; a task that may change
  // code otherwise runs it with prepare_checkout. A setup that fails before the agent fails the task.
  const setUp = async (): Promise<string> => {
    if (state.setupRan) return `${SETUP_SCRIPT} already ran in this run: the checkout is ready.`;
    await runSetup(files.checkout, files.logFile, ctx.env, ctx.agentUser ? asTheAgent(ctx) : undefined);
    state.setupRan = true;
    return `${SETUP_SCRIPT} ran: the checkout is ready.`;
  };
  if (runsSetup(step.task)) await setUp();
  else await skipSetup(step.task, files.logFile);

  // Each task's tokens are its own and fresh: a run outlasts an installation token's hour.
  const repo = repoPath(step.subject.repo);
  const gitToken = await ctx.mint(repo, { contents: "read" });
  await setAgentToken(asTheAgent(ctx), ctx.home, ctx.serverUrl, gitToken);
  const toolsToken = await ctx.mint(repo, TOOLS_TOKEN);
  // A retro files its factory tickets in the factory's own repo: only its tools get a token there.
  const factoryToken = afterCloseOf(step.task) ? await ctx.mint(ctx.own, FACTORY_TOKEN) : undefined;
  const runLogs = join(own.inputs, "logs");
  const tag = taskTag(run, step.task, startedAt, replyMark(step.task));
  const toolScope = {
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
  };
  if (ctx.agentUser && existsSync(own.inputs)) await shareWithAgentUser(ctx.agentUser, [own.inputs]);
  // The run's secrets beside its tokens, which no write and no push may hold.
  const secrets = [token, ...ctx.secrets, toolsToken, gitToken, ...(factoryToken ? [factoryToken] : [])];

  await ears.listener.absorb(tracker, step.subject, view);
  ears.readAt = view.readAt;
  const subjects = await watched(ctx, state);
  await ears.listener.prime(subjects, ctx.trackers);
  const interrupt = new AbortController();
  const head = await headOf(asTheAgent(ctx), files.checkout);
  const pollMs = ctx.pollMs ?? POLL_MS;
  const listening = pollMs
    ? ears.listener.watch({
        subjects,
        trackers: ctx.trackers,
        intervalMs: pollMs,
        hear: (on, entry) => hear(ctx, state, step, ears, interrupt, on, entry),
      })
    : undefined;
  const bearer = tools.serve(
    taskTools({
      scope: toolScope,
      token: toolsToken,
      ...(factoryToken ? { factoryToken } : {}),
      secrets,
      env: ctx.env,
      ...(preparesCheckout(step.task) ? { prepareCheckout: setUp } : {}),
    }),
  );
  let result: Result;
  let session: string | undefined;
  try {
    // The task's own bearer: the last task's is refused from now on.
    await writeMcpConfig(ctx.files.mcpConfig, ctx.agent.agent, { url: tools.url, bearer: bearer ?? "" });
    if (ctx.agentUser) await shareWithAgentUser(ctx.agentUser, [ctx.files.mcpConfig]);
    ({ result, session } = await runAgent(
      ctx,
      step,
      promptArgs,
      interrupt.signal,
      jobEndsAt(state),
      resumable(state, step),
    ));
  } finally {
    // No call of this task's agent is answered once its task is over.
    tools.serve(undefined);
    await listening?.stop();
    // Nothing of the agent's outlives its task: its delivery, or its work set aside, comes after.
    await stopAgent(ctx);
  }
  const workspace: Omit<Push, "subject" | "branch"> = {
    repo: files.repo,
    checkout: files.checkout,
    as: asTheAgent(ctx),
    head,
    serverUrl: ctx.serverUrl,
    token,
    secrets,
  };
  // The job's own cancel wins: the run doesn't go on to another task under a cancelled job.
  if (result === "cancelled" && interrupt.signal.aborted && ears.heard && !ctx.signal.aborted) {
    const aside = await setAsideStoppedWork({ ...workspace, subject: step.subject, branch: state.branch });
    if (aside) ears.heard.aside = aside;
    await endTask(ctx, run, state, step);
    const stopped = state.checklist.steps[state.checklist.done - 1];
    if (stopped) Object.assign(stopped, { end: "stopped", note: stoppedNote(ears.heard) });
    state.done.push({ ...step, stopped: true });
    ears.heard.stopped = step;
    await showWorking(ctx, run, state, "Thinking…");
    return { result: "success", outcome: { pushed: false } };
  }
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
      workspace,
    },
    tag,
    stagedPr(own.journal),
  );
  const prLine = delivered.pushed && delivered.pr !== undefined && step.task === "implement";
  if (!replied && !prLine)
    await tracker.comment(step.subject, `${fallbackReply(step.task, "success", 1)}\n\n${tag}`);

  await endTask(ctx, run, state, step);
  if (afterCloseOf(step.task)) await deleteWip(ctx, step.subject);
  state.done.push({
    ...step,
    ...(delivered.pushed ? { pushed: true } : {}),
    ...(session ? { session } : {}),
  });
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
 * The session `step` carries on (Q229): the same task's, on the same subject, when it is the run's
 * last and finished; a different task, or one a person stopped, starts afresh.
 */
function resumable(state: RunState, step: Step): string | undefined {
  const last = state.done.at(-1);
  if (!last || last.stopped || last.task !== step.task || !sameSubject(last.subject, step.subject))
    return undefined;
  return last.session;
}

/**
 * Runs the task's agent, stopped by the job's cancellation, by `interrupt`, or at the end of the
 * task's own time, which ends inside the job's. A task's time ends inside the run's: it never starts
 * past it (lib/runs.ts nextStep). It carries on `resume`, the session of the same task's last run,
 * when given, and starts afresh when the CLI no longer has it. With the agent's session.
 */
async function runAgent(
  ctx: RunnerContext,
  step: Step,
  promptArgs: Record<string, string>,
  interrupt: AbortSignal,
  jobEndsAt: number,
  resume?: string,
): Promise<{ result: Result; session?: string }> {
  const own = limitsOf(step.task);
  const { iterations } = own;
  const minutes = Math.min(
    ctx.agentMinutes ?? own.minutes,
    own.minutes,
    Math.max(0, (jobEndsAt - Date.now()) / 60_000),
  );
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
  const interrupted = () => {
    controller.abort(interrupt.reason);
  };
  interrupt.addEventListener("abort", interrupted);
  // Sandcastle waits for a stopped agent to exit by itself: past a grace period, the run goes on
  // without it, and stopAgent ends what's left.
  const given = new Promise<{ result: Result; message?: string; session?: string }>((done) => {
    controller.signal.addEventListener("abort", () => {
      setTimeout(() => {
        done({ result: "cancelled", message: "The agent didn't stop: left behind." });
      }, GRACE_MS).unref();
    });
  });
  const agent = (session?: string) =>
    runTask({
      ...ctx.agent,
      name: step.task,
      promptFile: resolve(ctx.factoryRoot, "runner/tasks", step.task, "prompt.md"),
      promptArgs,
      maxIterations: iterations,
      checkout: ctx.files.checkout,
      logFile: ctx.files.logFile,
      mcpConfig: ctx.files.mcpConfig,
      home: ctx.home,
      ...(session ? { resume: session } : {}),
      signal: controller.signal,
      ...(runAs(ctx) ? { as: runAs(ctx) } : {}),
    });
  // A resumed session gets one iteration, as Sandcastle resumes only a run's first: one that ends
  // it without the completion signal, or fails, is followed by a fresh start, with the task's own
  // iterations, in the same step, within its time. It is the same restart: the run's count of a
  // task's restarts (lib/runs.ts repeatLimit) is unchanged.
  const resumed = async () => {
    if (!resume) return agent();
    const outcome = await agent(resume);
    if (!outcome.resumed || outcome.result !== "failed" || controller.signal.aborted) return outcome;
    console.error(`${outcome.message ?? "The resumed session failed"}: ${step.task} starts afresh.`);
    return agent();
  };
  try {
    const { result, message, session } = await Promise.race([given, resumed()]);
    if (message) console.error(message);
    const kept = session ? { session } : {};
    if (result === "cancelled")
      return { result: controller.signal.reason === outOfTime ? "timeout" : "cancelled", ...kept };
    return { result, ...kept };
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", stop);
    interrupt.removeEventListener("abort", interrupted);
  }
}

/** How long the classifier may take over one entry, in ms. */
const CLASSIFY_MS = 3 * 60_000;

/** The subjects a working task listens to: the run's own, and on a ticket, its open PRs. */
async function watched(ctx: RunnerContext, state: RunState): Promise<Watched[]> {
  const { subject } = ctx.run;
  const list: Watched[] = [{ ref: subject, kind: state.kind }];
  if (state.kind !== "ticket") return list;
  try {
    for (const pull of await ctx.gh.pullsFrom(subject.repo, state.branch)) {
      if (pull.open) list.push({ ref: { repo: subject.repo, key: String(pull.number) }, kind: "pr" });
    }
  } catch (error) {
    console.error("Listening to the ticket's PRs failed:", error);
  }
  return list;
}

/**
 * Hears a person's new entry while `step` works: the classifier sorts it, the checklist gets a
 * line for it, and a redirect or a stop stops the task. False once a stop ends the run.
 */
async function hear(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  ears: Ears,
  interrupt: AbortController,
  on: Watched,
  entry: ConversationEntry,
): Promise<boolean> {
  const verdict = await classify(ctx, step, on, entry);
  console.log(`Heard ${entry.url}: ${verdict}.`);
  (state.checklist.heard ??= []).push(heardLine(ctx, step, entry, verdict));
  await showWorking(ctx, ctx.run, state, workingText(step.task));
  if (verdict === "continue") return true;
  // A stop wins over a redirect, and over an earlier redirect's task, which is already stopped.
  if (verdict === "stop" || !ears.heard) ears.heard = { on, entry, verdict };
  if (!interrupt.signal.aborted) interruptTask(interrupt, verdict);
  return verdict !== "stop";
}

/**
 * Stops the task's agent for a person's redirect or stop, through the abort of its Sandcastle run;
 * past a grace period, runAgent goes on without an agent that didn't exit, and stopAgent kills it.
 */
function interruptTask(interrupt: AbortController, verdict: Verdict): void {
  interrupt.abort(new Error(`A person's ${verdict} stopped the task.`));
}

/** The classifier's answer to `entry`, as it printed it, or none. */
async function askClassifier(
  ctx: RunnerContext,
  step: Step,
  on: Watched,
  entry: ConversationEntry,
): Promise<string | undefined> {
  // An empty folder of its own, outside any checkout: no repo's instructions or MCP servers load.
  const dir = await mkdtemp(join(ctx.files.agent, "classify-"));
  // Copilot's, an empty home of its own too: Copilot reads the MCP servers in its home's config,
  // which a task's agent can write, and has no flag to leave them out. Its login is a variable.
  const home =
    ctx.agent.agent === "copilot" ? await mkdtemp(join(ctx.files.agent, "classify-home-")) : ctx.home;
  try {
    await emptyRepo(dir);
    if (ctx.agentUser) await shareWithAgentUser(ctx.agentUser, home === ctx.home ? [dir] : [dir, home]);
    return await ask({
      agent: ctx.agent.agent,
      model: ctx.agent.model,
      name: "classify",
      promptFile: resolve(ctx.factoryRoot, "runner/classify/prompt.md"),
      promptArgs: {
        REPO: repoPath(on.ref.repo),
        SUBJECT: subjectName(on.ref.key),
        KIND: on.kind,
        TASK: `${nameOf(step.task)} on ${subjectName(step.subject.key)}`,
        ENTRY: element("entry", { kind: entry.kind, author: entry.author }, escapeText(entry.body)),
      },
      dir,
      home,
      logFile: ctx.files.logFile,
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.classifyMs ?? CLASSIFY_MS)]),
      tag: "verdict",
      ...(ctx.agentUser ? { as: asAgentUser(ctx.agentUser, home) } : {}),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (home !== ctx.home) await rm(home, { recursive: true, force: true });
  }
}

/** One short agent call, with no tools at all, that sorts a person's entry: unsure is `continue`. */
async function classify(
  ctx: RunnerContext,
  step: Step,
  on: Watched,
  entry: ConversationEntry,
): Promise<Verdict> {
  const answer = await askClassifier(ctx, step, on, entry);
  const verdict = answer?.trim().toLowerCase();
  return verdict === "redirect" || verdict === "stop" ? verdict : "continue";
}

/** A person's entry as a working comment's line names it, a link with its time: "ruben's comment at 14:02 UTC". */
function entryName(entry: ConversationEntry): string {
  const body = entry.kind === "ticket body" || entry.kind === "PR body";
  const what = body ? `edit of the ${entry.kind === "PR body" ? "PR" : "ticket"}` : entry.kind;
  // A body's time is when it was written; its edit is about now.
  const at = (body ? new Date() : new Date(entry.createdAt)).toISOString().slice(11, 16);
  return `[${entry.author}'s ${what}](${entry.url}) at ${at} UTC`;
}

/** The checklist's line for an entry the run heard while `step` worked, with what it made of it. */
function heardLine(ctx: RunnerContext, step: Step, entry: ConversationEntry, verdict: Verdict): string {
  const name = stepName(step, ctx.run.subject);
  const what = {
    continue: `continuing, picked up after ${name}`,
    redirect: `redirected: ${name} stopped`,
    stop: `stopping the run: ${name} stopped`,
  }[verdict];
  return `${entryName(entry)}: ${what}`;
}

/** Who stopped a task, and why, as its checklist line says. */
const stoppedNote = (heard: Heard): string =>
  `stopped by ${entryName(heard.entry)}, which ${heard.verdict === "stop" ? "stopped the run" : "redirected it"}`;

/** What a redirect stopped, as the next task's prompt is told it. */
function interruption(ctx: RunnerContext, heard: Heard, last: Step): string {
  const by = `${heard.entry.author} wrote ${heard.entry.url}`;
  if (!heard.stopped) return `Nothing: ${stepName(last, ctx.run.subject)} had finished when ${by}.`;
  const name = stepName(heard.stopped, ctx.run.subject);
  if (!heard.aside) return `${name}, which stopped before it finished, and pushed nothing, when ${by}.`;
  return `${name}, which stopped before it finished when ${by}: ${asideText(heard.aside)}`;
}

/** Where a stopped task's work went, as a sentence of a reply or a prompt. */
function asideText(aside: SetAside): string {
  if ("branch" in aside) return `its work so far is on the branch \`${aside.branch}\`.`;
  return `I couldn't push the stopped work: ${aside.why}.`;
}

/** Ends the run for a person's stop: a reply where they asked, saying where the run got to. */
async function stopRun(ctx: RunnerContext, state: RunState, heard: Heard): Promise<void> {
  const { run } = ctx;
  const task = (heard.stopped ?? state.done.at(-1))?.task ?? "plan";
  // Its tag's start is the stop's time: it answers the stop, and what came before it; what a person
  // wrote after it was never classified, and a run of its own reads it.
  const at = Math.min(Date.now() - READ_MARGIN_MS, Date.parse(heard.entry.createdAt));
  const tag = taskTag(run, task, new Date(at).toISOString(), null);
  const name = heard.stopped ? stepName(heard.stopped, run.subject) : "";
  const aside = heard.aside;
  const wip = !aside
    ? ""
    : "branch" in aside
      ? ` ${name}'s work so far is on the branch \`${aside.branch}\`.`
      : ` I couldn't push ${name}'s stopped work: ${aside.why}.`;
  const body = `I've stopped, as ${heard.entry.author} asked.${wip} Where the run got to:\n\n${checklistOf(run, state)}\n\n${tag}`;
  await ctx.trackers.of(heard.on.ref).comment(heard.on.ref, body);
}
