// The runner: does a run's tasks one after the other, in one job. Each task is a CLI call with its
// own prompt, against the run's one factory tool server, which the runner starts as itself and
// hands each task's scope, carrying what the run as a whole knows (lib/tools/server.ts). The same
// task again right after itself resumes its agent's session (Q229). After each task, the run goes on with the next (lib/runs.ts nextStep) or ends; new human
// input at a task boundary starts plan (Q277), before the step that would come next, which follows
// the plan unless the plan hands off. While implement or review works, the runner listens
// (lib/listen.ts), and new input starts a plan beside it (Q272, Q274), one at a time, which answers
// and directs the run: carry on, redirect implement, or stop. A plan beside that answers nothing,
// as when it times out, gives its input back: the next plan beside takes it, and after a second
// miss the boundary's plan. A stopped task's work goes to the run's `-wip` branch (Q219); on a PR
// whose head isn't the factory's, the runner pushes nothing (Q283). After a normal end, a stop, or
// a limit's needs-human, the run listens on for a while, and new input there wakes it for its next
// task (Q222). The agent runs as its own OS user where the job has one, and a plan beside a
// working task as another (lib/agent-user.ts). Host-agnostic: the entry point hands it its
// clients, its files and how to mint tokens.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentName, Effort, RunAs, TaskOutcome } from "./agent.ts";
import { runTask } from "./agent.ts";
import {
  asAgent,
  asAgentUser,
  runAsAgent,
  seenBy,
  shareWithAgentUser,
  stopAgentUser,
  type AgentUser,
} from "./agent-user.ts";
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
  notesTaken,
  showWorking,
  taskTag,
  triedRun,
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
import { Listener, parsePollSteps, POLL_STEPS, type Watched } from "./listen.ts";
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
} from "./runs.ts";
import { runSetup, SETUP_SCRIPT, skipSetup } from "./setup.ts";
import { repoPath, subjectName, type SubjectRef } from "./subject.ts";
import {
  afterCloseOf,
  BESIDE,
  isFactoryPr,
  limitsOf,
  mustReply,
  preparesCheckout,
  promptOf,
  replyMark,
  runsSetup,
  showsConversation,
  workingText,
  type TaskName,
} from "./tasks.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN, writeMcpConfig } from "./tools/config.ts";
import { startToolServer, taskTools, type ToolHost } from "./tools/server.ts";
import { directionOf, handOffs, readJournal, stagedPr, type Direction } from "./tools/journal.ts";
import type { RunScope, ToolScope } from "./tools/scope.ts";
import { prNamingText, type Trackers } from "./trackers.ts";
import { element, escapeText } from "./xml.ts";
import {
  headOf,
  setAgentToken,
  setAsideStoppedWork,
  snapshotCheckout,
  writeAgentHome,
  type Push,
  type SetAside,
  wipBranch,
} from "./workspace.ts";

/**
 * The files of a run on its runner: the runner's own, in `temp` and its clone `repo`, per task a
 * journal of its writes and a mark of a failed write; in the agent's folder `agent` what the
 * agent works in and reads: its checkout, the MCP config and each task's inputs; and in `plan`
 * what a plan beside a working task works in and reads, which the agent can't reach.
 */
export type RunFiles = {
  repo: string;
  agent: string;
  checkout: string;
  stateFile: string;
  logFile: string;
  mcpConfig: string;
  /** The folder of a plan beside a working task: its copies, and its home when it has its own user. */
  plan: string;
  /** The runner's own folder, which the agent's user can't reach. */
  temp: string;
};

export type RunnerContext = BaseContext & {
  run: Run;
  files: RunFiles;
  /** Where the factory's runs are, and their logs; and the factory's own repo, owner/name. */
  runs: FactoryRepo;
  own: string;
  /** The agent, its model and effort, and the effort of a plan beside a working task (Q275): plan's own by default. */
  agent: { agent: AgentName; model: string; effort: Effort; besideEffort?: Effort };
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
  /** The poll schedule, as FACTORY_POLL_STEPS writes it (Q287): POLL_STEPS by default. */
  pollSteps?: string;
  /** A fixed wait between a working task's reads, in ms, in place of the schedule, as a test's; 0 for never. */
  pollMs?: number;
  /** How long a plan beside a working task gets, in ms: BESIDE's 10 minutes by default. */
  besideMs?: number;
  /** How long the run listens after it ends, in minutes, reset by each new input: 0 for never. */
  listenMinutes?: number;
  /** Starts the runs a hand-off asks for on other subjects, as the run settles (Q267); none, none start there. */
  host?: Host;
  /** The agent's own OS user; none runs the agent as the runner. */
  agentUser?: AgentUser;
  /** The own OS user of a plan beside a working task; none runs it as the agent's, or the runner. */
  planUser?: AgentUser;
};

/**
 * A person's entry the run heard while a task worked, on its subject; and how many plans beside a
 * task took it and answered nothing, which timed out or failed: after two, the boundary's plan takes it.
 */
type Entry = { on: Watched; entry: ConversationEntry; misses?: number };

/** How many plans beside a task may miss an entry before it waits for the boundary's. */
const MISSES = 2;

/**
 * A plan beside the last task that redirected or stopped the run (Q272): the latest entry it
 * answered, its instruction for implement, what it stopped, and where the stopped task's work went.
 */
type Heard = {
  on: Watched;
  entry: ConversationEntry;
  direction: "redirect_implement" | "stop";
  instruction?: string;
  stopped?: Step;
  /** Where the stopped task's work went. */
  aside?: SetAside;
};

/**
 * What the run listens with across its tasks: the redirect or stop a plan beside the last task
 * made; when the last task read its subject, as what came after that no task has read; the
 * entries no plan took yet, which the next plan beside, or the boundary's, takes (Q274); the
 * notes plans beside the last task left for the next (carry_on); and the plan beside the task at
 * work, while it works.
 */
type Ears = {
  listener: Listener;
  heard?: Heard;
  readAt?: string;
  queue: Entry[];
  notes: { on: Watched; note: string }[];
  beside?: Promise<void>;
  /** What comes after the plan that went before it for input left at a boundary. */
  then?: Next;
};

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

/** The run's poll schedule: FACTORY_POLL_STEPS's, or the default when it's unset or not one. */
function pollSteps(ctx: RunnerContext) {
  try {
    return parsePollSteps(ctx.pollSteps ?? POLL_STEPS);
  } catch (error) {
    console.error(`FACTORY_POLL_STEPS: ${String(error)} The default ${POLL_STEPS} holds.`);
    return parsePollSteps(POLL_STEPS);
  }
}

/** When the job's time is up, in ms: the run's tasks and its listening end there, so End gets the rest. */
const jobEndsAt = (state: RunState) => state.startedAt + JOB_MINUTES * 60_000;

/**
 * Runs the run's tasks from the state Begin wrote, until the run ends, reaches a limit or a task
 * fails; the state then says which, for the run's end step, and so does what it returns.
 */
export async function runTasks(started: RunnerContext): Promise<RunState["end"]> {
  const state = await readState(started.stateFile);
  if (!state) return undefined;
  // A run that took a working comment over does its pending try (lib/base.ts triedRun).
  const ctx = { ...started, run: triedRun(started.run, state) };
  const ears: Ears = { listener: new Listener(pollSteps(ctx)), queue: [], notes: [] };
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
      // What the step was to get, and what plans beside the last task left, wait in the pause.
      const left = [step.note, ...ears.notes.splice(0).map((n) => n.note)].filter(Boolean).join("\n\n");
      if (left) state.checklist.notes = left;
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
      // What the task was to get, and what plans beside it left for after it, wait for the next
      // try, in the checklist its working comment keeps.
      const left = [
        step.note,
        ...ears.notes.splice(0).map((n) => n.note),
        (ears.heard as Heard | undefined)?.instruction,
      ];
      const notes = left.filter(Boolean).join("\n\n");
      if (notes) state.checklist.notes = notes;
      state.end = { kind: "failed", result, why: why ? `${ended}: ${why}` : ended };
      await save();
      return state.end;
    }
    const elapsedMs = Date.now() - state.startedAt;
    const heard = ears.heard as Heard | undefined;
    if (heard?.direction === "stop") {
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
      next = redirectStep(done, (heard.stopped ?? step).subject, redirection(ctx, heard, step), elapsedMs);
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
    // A plan that went before a step, for input left at a boundary: the step comes after it, unless
    // the plan handed off, as its hand-off takes the step's place.
    const deferred = ears.then;
    delete ears.then;
    if (deferred && "end" in next) next = deferred;
    // What plans beside the task left for the next (carry_on): the next task gets the notes; a run
    // that would end goes on with plan for them (Q277), counted afresh.
    const notes = ears.notes.splice(0);
    const note = notes.map((n) => n.note).join("\n\n") || undefined;
    if ("step" in next && note) next.step.note = [next.step.note, note].filter(Boolean).join("\n\n");
    // Input no plan took, on one subject at a time: plan starts for it before whatever comes next,
    // which waits for it (Q277); the rest waits for the boundary after that plan.
    const [first] = ears.queue;
    const waiting = first ? ears.queue.filter((e) => sameSubject(e.on.ref, first.on.ref)) : [];
    const on = waiting[0]?.on ?? ("end" in next ? notes[0]?.on : undefined);
    if (on && "step" in next && next.step.task === "plan" && sameSubject(next.step.subject, on.ref)) {
      // The plan that comes next is on their subject: it answers them.
      ears.queue = ears.queue.filter((e) => !waiting.includes(e));
    } else if (on) {
      const plan = inputStep(on, elapsedMs, "end" in next ? note : undefined);
      if ("step" in plan) {
        ears.queue = ears.queue.filter((e) => !waiting.includes(e));
        if (!("end" in next)) ears.then = next;
        state.woke = state.done.length;
        next = plan;
      } else if ("end" in next) next = plan;
      else console.log(`Input on ${subjectName(on.ref.key)} waits: ${"limit" in plan ? plan.limit : ""}`);
    }
    if ("step" in next) {
      state.current = next.step;
      state.checklist.steps.push({ task: next.step.task, key: next.step.subject.key });
    } else {
      delete state.current;
      state.end = "limit" in next ? { kind: "limit", why: next.limit } : { kind: "done" };
      // At a limit, what plans beside the task left waits in the pause, for the plan that carries on.
      if ("limit" in next && note) state.checklist.notes = note;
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
 * The warm window (Q222): after a normal end, a stop, or a limit's needs-human, the run shows as
 * ended (settleRun), agent:working off and no working comment, and listens on for `listenMinutes`, never
 * past the job's time. The first new input on its subjects wakes it: true, with its next step
 * current. False when the window closes on nothing, or the run can't take the input, as past its
 * time; the input then waits for a run of its own.
 */
async function listenOn(ctx: RunnerContext, state: RunState, ears: Ears): Promise<boolean> {
  if (state.end?.kind !== "done" && state.end?.kind !== "limit" && state.end?.kind !== "stopped")
    return false;
  const minutes = ctx.listenMinutes ?? 0;
  const closesAt = Math.min(Date.now() + minutes * 60_000, jobEndsAt(state));
  if (!minutes || ctx.pollMs === 0 || closesAt <= Date.now() || ctx.signal.aborted) return false;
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
    // A plan woken at a limit gets what the run left in the pause (L3): the notes come off the
    // pause's note, so a second limit's notes don't stand in for them unread.
    if (state.end.kind === "limit" && state.checklist.notes) {
      next.step.note = [state.checklist.notes, next.step.note].filter(Boolean).join("\n\n");
      await notesTaken(fresh, ctx.run, state, state.end.why);
      delete state.checklist.notes;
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
    ...(ctx.pollMs ? { intervalMs: ctx.pollMs } : {}),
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
    BRANCH: state.branch,
    // How the PR names the ticket, as its tracker links them (lib/trackers.ts prNaming).
    PR_NAMING:
      view.kind === "ticket"
        ? prNamingText(step.subject)
        : "Keep the PR's title, and how its body names its ticket, as they are",
    CHANGES: renderChanges(changesSince(handledBefore(view), view.snapshot)),
    INTERRUPTED: step.interrupted ?? "None.",
    NOTE: step.note ?? "None.",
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
  const pull = view.kind === "pr" ? await ctx.gh.pull(issueRef(step.subject)) : undefined;
  // On a PR that isn't the factory's own, the runner pushes nothing, on any path (Q283); a task
  // after the PR's close works on a branch of its own.
  const foreign = pull !== undefined && !afterCloseOf(step.task) && !isFactoryPr(pull, ctx.appLogin);
  const toolScope = {
    task: step.task,
    run: runScope(ctx, state, index === 0 && state.done.length === 0),
    runName: runName(run),
    subject: step.subject,
    apiUrl: ctx.apiUrl,
    serverUrl: ctx.serverUrl,
    replyTag: tag,
    ...(state.workingComment === undefined ? {} : { workingComment: { id: state.workingComment } }),
    branch: state.branch,
    app: ctx.appLogin,
    ...(pull ? { head: pull.headOid } : {}),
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
  // Each person's new entry waits in the queue; after each poll, a plan beside implement or review
  // takes those on one subject (Q272, Q274), one plan at a time. Beside any other task, and once
  // the task is over, they wait for the boundary.
  let over = false;
  const pump = (): void => {
    const open = (e: Entry) => (e.misses ?? 0) < MISSES;
    const first = ears.queue.find(open);
    if (over || ears.beside || !first || interrupt.signal.aborted) return;
    if (!BESIDE.beside.includes(step.task)) return;
    const taken = ears.queue.filter((e) => open(e) && sameSubject(e.on.ref, first.on.ref));
    ears.queue = ears.queue.filter((e) => !taken.includes(e));
    ears.beside = (async () => {
      const heard = await planBeside(ctx, state, step, taken, tools, ears.listener, {
        commit: head,
        token,
      }).catch((error: unknown) => {
        console.error("The plan beside the task failed:", error);
        return undefined;
      });
      // A plan that neither replied nor directed the run answered nothing: its entries go back to
      // the queue, for the next plan beside or the boundary's.
      if (!heard?.replied && !heard?.direction) {
        console.error(`The plan beside ${step.task} answered nothing: its input waits for the next plan.`);
        ears.queue.unshift(...taken.map((e) => ({ ...e, misses: (e.misses ?? 0) + 1 })));
        return;
      }
      await decide(ctx, state, step, ears, interrupt, taken, heard.direction, heard.replied);
    })()
      .catch((error: unknown) => {
        console.error("Taking the plan's decision failed:", error);
      })
      .finally(() => {
        delete ears.beside;
        pump();
      });
  };
  const listening =
    ctx.pollMs !== 0
      ? ears.listener.watch({
          subjects,
          trackers: ctx.trackers,
          ...(ctx.pollMs ? { intervalMs: ctx.pollMs } : {}),
          hear: (on, entry) => {
            console.log(`Heard ${entry.url}.`);
            ears.queue.push({ on, entry });
            return Promise.resolve(true);
          },
          polled: pump,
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
      onReply: () => {
        ears.listener.restart();
      },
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
      view.kind,
      promptArgs,
      interrupt.signal,
      jobEndsAt(state),
      resumable(state, step),
    ));
  } finally {
    over = true;
    // No call of this task's agent is answered once its task is over.
    tools.serve(undefined);
    await listening?.stop();
    // A plan beside the task decides, within its own time, before the boundary.
    while (ears.beside) await ears.beside;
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
  // On a PR that isn't the factory's, plan only answers (Q283): nothing of its goes there, and
  // its commits and files leave the checkout before the run's next task reads it.
  const discard = async () => {
    const agentGit = (...args: string[]) =>
      runAsAgent(asTheAgent(ctx), "git", ["-C", files.checkout, ...args], files.checkout);
    await agentGit("reset", "-q", "--hard", head);
    await agentGit("clean", "-q", "-fd");
  };
  // The job's own cancel wins: the run doesn't go on to another task under a cancelled job.
  if (result === "cancelled" && interrupt.signal.aborted && ears.heard && !ctx.signal.aborted) {
    if (foreign) await discard();
    const aside = foreign
      ? undefined
      : await setAsideStoppedWork({ ...workspace, subject: step.subject, branch: state.branch });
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
  if (foreign) await discard();
  const refused = existsSync(own.failed);
  const journal = readJournal(own.journal);
  if (refused) return { result: "failed", why: readFileSync(own.failed, "utf8").trim() };
  // A task that signalled completion without the reply its prompt asks for hasn't done its work:
  // it fails, so the fallback's "I've finished …" never hides it.
  const replied = journal.some((d) => d.tool === "reply" || d.tool === "submit_review");
  if (mustReply(step.task) && !replied) {
    return { result: "failed", why: `${step.task} wrote no reply, which its prompt asks for.` };
  }
  const delivered = foreign
    ? { pushed: false }
    : await deliver(
        step,
        state,
        { gh: ctx.gh, trackers: ctx.trackers, appLogin: ctx.appLogin, workspace },
        tag,
        stagedPr(own.journal),
      );
  const prLine = delivered.pushed && delivered.pr !== undefined && step.task === "implement";
  if (!replied && !prLine)
    await tracker.comment(step.subject, `${fallbackReply(step.task, "success", 1)}\n\n${tag}`);

  await endTask(ctx, run, state, step);
  // The task's replies are posted: the poll schedule's clock starts again (Q288).
  ears.listener.restart();
  if (afterCloseOf(step.task)) await deleteWip(ctx, step.subject);
  state.done.push({
    ...step,
    ...(delivered.pushed ? { pushed: true } : {}),
    ...(session ? { session } : {}),
  });
  state.retroTickets += journal.filter((d) => d.tool === "file_retro_ticket").length;
  let handOff: Step | undefined;
  for (const { task, on, instruction } of handOffs(own.journal)) {
    const target: SubjectRef = on ? { repo: step.subject.repo, key: on } : step.subject;
    const next = { task: task as TaskName, subject: target, ...(instruction ? { note: instruction } : {}) };
    if (staysInRun(run.subject, step.subject, next)) handOff = next;
    // Another subject's run gets the hand-off's task and instruction on its mark (M4).
    else state.starts.push({ ...target, task: next.task, ...(instruction ? { note: instruction } : {}) });
  }
  await showWorking(ctx, run, state, "Thinking…");
  return {
    result: "success",
    outcome: {
      ...(handOff ? { handOff } : {}),
      pushed: delivered.pushed,
      // A push to a PR, as plan's there, moves its head: a review follows (Q240, Q282).
      ...(delivered.pr
        ? { pr: delivered.pr }
        : delivered.pushed && view.kind === "pr"
          ? { pr: step.subject }
          : {}),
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
  kind: "ticket" | "pr",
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
      promptFile: resolve(ctx.factoryRoot, "runner/tasks", promptOf(step.task, kind)),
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

/** The subjects a working task listens to: the run's own, and on a ticket, its open PRs. */
async function watched(ctx: RunnerContext, state: RunState): Promise<Watched[]> {
  const { subject } = ctx.run;
  const list: Watched[] = [{ ref: subject, kind: state.kind }];
  if (state.kind !== "ticket") return list;
  try {
    for (const pull of await ctx.gh.pullsFrom(subject.repo, state.branch)) {
      // A person's PR from the branch is theirs, in a queue of its own (L2): its run answers it.
      if (pull.open && isFactoryPr(pull, ctx.appLogin))
        list.push({ ref: { repo: subject.repo, key: String(pull.number) }, kind: "pr" });
    }
  } catch (error) {
    console.error("Listening to the ticket's PRs failed:", error);
  }
  return list;
}

/** The home of a plan beside a working task with a user of its own: in its own folder. */
export const planHome = (files: Pick<RunFiles, "plan">): string => join(files.plan, "home");

/**
 * The plan beside `step` (Q272, Q286), on the subject of `taken`, the entries it answers: its own
 * bearer and scope, whose writes are reply, write_plan and direct_run; as its own OS user where
 * the job has one, with its own home, which the working agent can't reach, nor it the agent's
 * folder; in a throwaway copy of `from.commit`, the working task's start, made from the runner's
 * own clone, in a folder of its own, and deleted after. At most BESIDE's minutes, inside the job's,
 * the copy among them; once they're up, its user's processes end at once. What it decided with
 * direct_run, and whether it replied, before its time ran out or not; none when it failed before
 * it ran.
 */
async function planBeside(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  taken: Entry[],
  tools: ToolHost,
  listener: Listener,
  from: { commit: string; token: string },
): Promise<{ direction?: Direction; replied: boolean } | undefined> {
  const { run, files } = ctx;
  const on = taken[0]?.on;
  if (!on) return undefined;
  const user = ctx.planUser;
  const home = user ? planHome(files) : ctx.home;
  const as = asAgent(user, home);
  const ms = Math.min(ctx.besideMs ?? BESIDE.minutes * 60_000, Math.max(0, jobEndsAt(state) - Date.now()));
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ms)]);
  const stop = async () => {
    if (!user) return;
    try {
      await stopAgentUser(user);
    } catch (error) {
      console.error("Stopping the plan's processes failed:", error);
    }
  };
  // Its time is up: its processes end at once.
  const stopNow = () => void stop();
  signal.addEventListener("abort", stopNow);
  await mkdir(files.plan, { recursive: true });
  await mkdir(join(files.temp, "factory-tasks"), { recursive: true });
  // Its journal and failure mark, in the runner's own folder: only the tool server writes them.
  const own = await mkdtemp(join(files.temp, "factory-tasks", "beside-"));
  const dir = await mkdtemp(join(files.plan, "plan-beside-"));
  const journal = join(own, "factory-tools-journal.jsonl");
  const checkout = join(dir, "checkout");
  const mcpConfig = join(dir, "factory-mcp.json");
  try {
    if (user) {
      if (!existsSync(home)) {
        await mkdir(home, { recursive: true });
        await writeAgentHome(home, ctx.factoryRoot, seenBy(user, ctx.factoryRoot));
      }
      await shareWithAgentUser(user, [home, dir]);
    }
    await snapshotCheckout(
      { repo: files.repo, serverUrl: ctx.serverUrl, token: from.token },
      from.commit,
      as,
      checkout,
      signal,
    );
    const view = await ctx.trackers.of(on.ref).read(on.ref);
    const startedAt = new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString();
    const toolsToken = await ctx.mint(repoPath(on.ref.repo), TOOLS_TOKEN);
    const scope: ToolScope = {
      task: "plan",
      beside: { task: step.task, key: step.subject.key },
      run: runScope(ctx, state, false),
      runName: runName(run),
      subject: on.ref,
      apiUrl: ctx.apiUrl,
      serverUrl: ctx.serverUrl,
      replyTag: taskTag(run, "plan", startedAt, null),
      branch: state.branch,
      app: ctx.appLogin,
      runLog: files.logFile,
      journal,
      failFile: join(own, "factory-tools-failed"),
    };
    const secrets = [toolsToken, ...ctx.secrets];
    const onReply = () => {
      listener.restart();
    };
    const bearer = tools.serve(
      taskTools({ scope, token: toolsToken, secrets, env: ctx.env, onReply }),
      "beside",
    );
    // In its own folder, which only its user reaches: the working agent can't read its bearer.
    await writeMcpConfig(mcpConfig, ctx.agent.agent, { url: tools.url, bearer: bearer ?? "" });
    if (user) await shareWithAgentUser(user, [mcpConfig]);
    signal.throwIfAborted();
    // An agent that doesn't stop is left behind: its bearer goes, and stop ends it.
    const left = new Promise<TaskOutcome>((done) => {
      signal.addEventListener("abort", () => {
        setTimeout(() => {
          done({ result: "cancelled", resumed: false });
        }, GRACE_MS).unref();
      });
    });
    const outcome = await Promise.race([
      left,
      runTask({
        ...ctx.agent,
        effort: ctx.agent.besideEffort ?? ctx.agent.effort,
        name: "plan",
        promptFile: resolve(ctx.factoryRoot, "runner/tasks", promptOf("plan", on.kind, true)),
        promptArgs: {
          REPO: repoPath(on.ref.repo),
          NUMBER: on.ref.key,
          SUBJECT: subjectName(on.ref.key),
          KIND: on.kind,
          WORKING: stepName(step, run.subject),
          ENTRIES: taken
            .map(({ entry }) =>
              element(
                "entry",
                { kind: entry.kind, author: entry.author, url: entry.url },
                escapeText(entry.body),
              ),
            )
            .join("\n"),
          CONVERSATION: renderConversation(view.conversation, view.kind, on.ref.key),
        },
        maxIterations: limitsOf("plan").iterations,
        checkout,
        logFile: files.logFile,
        mcpConfig,
        home,
        signal,
        ...(user ? { as: asAgentUser(user, home) } : {}),
      }),
    ]);
    if (outcome.result !== "success")
      console.error(`The plan beside ${step.task} ended as ${outcome.result}: the run carries on.`);
    // What it did before its time ran out, or it failed, counts.
    const direction = directionOf(journal);
    return {
      replied: readJournal(journal).some((d) => d.tool === "reply"),
      ...(direction ? { direction } : {}),
    };
  } finally {
    tools.serve(undefined, "beside");
    signal.removeEventListener("abort", stopNow);
    await stop();
    // Nothing it wrote is kept (Q286): its copy, its user's, goes as its user; the rest as the runner.
    await runAsAgent(as, "rm", ["-rf", checkout], dir).catch((error: unknown) => {
      console.error("Deleting the plan's copy failed:", error);
    });
    await rm(dir, { recursive: true, force: true });
    await rm(own, { recursive: true, force: true });
  }
}

/**
 * Takes a plan's decision on `taken`, the entries it answered while `step` worked: the checklist's
 * line for it (Q276); a note for the next task; or a redirect or a stop, which stops the task. None
 * is carry_on. A stop wins over a redirect.
 */
async function decide(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  ears: Ears,
  interrupt: AbortController,
  taken: Entry[],
  direction: Direction = { directed: "carry_on" },
  replied = false,
): Promise<void> {
  const last = taken.at(-1);
  if (!last) return;
  const what =
    direction.directed === "carry_on"
      ? direction.note
        ? `after this ${step.task}`
        : replied
          ? "answered"
          : "carried on"
      : direction.directed === "stop"
        ? "stopped"
        : "redirected implement";
  console.log(`The plan beside ${step.task}: ${what}.`);
  (state.checklist.heard ??= []).push(`${taken.map((e) => entryName(e.entry)).join(", ")}: ${what}`);
  await showWorking(ctx, ctx.run, state, workingText(step.task));
  if (direction.directed === "carry_on") {
    if (direction.note) ears.notes.push({ on: last.on, note: direction.note });
    return;
  }
  if (direction.directed === "stop" || !ears.heard) {
    ears.heard = {
      on: last.on,
      entry: last.entry,
      direction: direction.directed,
      ...(direction.directed === "redirect_implement" ? { instruction: direction.instruction } : {}),
    };
  }
  // Through the abort of its Sandcastle run; past a grace period, runAgent goes on without an agent
  // that didn't exit, and stopAgent kills it.
  if (!interrupt.signal.aborted)
    interrupt.abort(new Error(`A plan's ${direction.directed} stopped the task.`));
}

/** What the run as a whole knows, as a task's tools get it. */
const runScope = (ctx: RunnerContext, state: RunState, first: boolean): RunScope => ({
  subject: ctx.run.subject,
  first,
  done: state.done.map((d) => ({
    task: d.task,
    key: d.subject.key,
    ...(d.pushed ? { pushed: true } : {}),
    ...(d.stopped ? { stopped: true } : {}),
  })),
  retroTickets: state.retroTickets,
});

/** A person's entry as a working comment's line names it, a link with its time: "ruben's comment at 14:02 UTC". */
function entryName(entry: ConversationEntry): string {
  const body = entry.kind === "ticket body" || entry.kind === "PR body";
  const what = body ? `edit of the ${entry.kind === "PR body" ? "PR" : "ticket"}` : entry.kind;
  // A body's time is when it was written; its edit is about now.
  const at = (body ? new Date() : new Date(entry.createdAt)).toISOString().slice(11, 16);
  return `[${entry.author}'s ${what}](${entry.url}) at ${at} UTC`;
}

/** Who stopped a task, and why, as its checklist line says. */
const stoppedNote = (heard: Heard): string =>
  `stopped by ${entryName(heard.entry)}, which ${heard.direction === "stop" ? "stopped the run" : "redirected it"}`;

/** What a redirect stopped, and the plan's instruction, as implement's prompt is told it. */
function redirection(ctx: RunnerContext, heard: Heard, last: Step): string {
  const by = `${heard.entry.author} wrote ${heard.entry.url}`;
  const name = heard.stopped ? stepName(heard.stopped, ctx.run.subject) : "";
  const stopped = !heard.stopped
    ? `Nothing: ${stepName(last, ctx.run.subject)} had finished when ${by}.`
    : !heard.aside
      ? `${name}, which stopped before it finished, and pushed nothing, when ${by}.`
      : `${name}, which stopped before it finished when ${by}: ${asideText(heard.aside)}`;
  return `${stopped}\n\nThe instruction, from the plan that answered: ${heard.instruction ?? ""}`;
}

/** Where a stopped task's work went, as a sentence of a reply or a prompt. */
function asideText(aside: SetAside): string {
  if ("branch" in aside) return `its work so far is on the branch \`${aside.branch}\`.`;
  return `I couldn't push the stopped work: ${aside.why}.`;
}

/** Ends the run's work for a plan's stop: a reply where the person asked, saying where the run got to. */
async function stopRun(ctx: RunnerContext, state: RunState, heard: Heard): Promise<void> {
  const { run } = ctx;
  const task = (heard.stopped ?? state.done.at(-1))?.task ?? "plan";
  // Its tag's start is the stop's time: it answers the stop, and what came before it; what a person
  // wrote after it no plan answered, and the warm window or a run of its own reads it.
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
