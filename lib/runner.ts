// The runner: does a run's tasks one after the other, in one job. Each task is a CLI call with its
// own prompt (lib/task-agent.ts), against the run's one factory tool server, which the runner
// starts as itself and hands each task's scope, carrying what the run as a whole knows
// (lib/tools/server.ts). After each task, the run goes on with the next (lib/runs.ts nextStep) or
// ends; new human input at a task boundary starts plan (Q277), before the step that would come
// next, which follows the plan unless the plan hands off. While implement or review works, new
// input starts a plan beside it (lib/beside.ts), which may stop the task (lib/stop.ts). Each task's
// work is delivered (lib/deliver.ts), or, on a PR whose head isn't the factory's, nothing is pushed
// (Q283). After a normal end, a stop, or a limit's needs-human, the run listens on for a while
// (lib/warm.ts). Host-agnostic: the entry point hands it its clients, its files and how to mint
// tokens (lib/runner-context.ts).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shareWithAgentUser, runAsAgent } from "./agent-user.ts";
import {
  beginTask,
  endTask,
  fallbackReply,
  READ_MARGIN_MS,
  showWorking,
  takeHandOffs,
  taskTag,
  triedRun,
} from "./base.ts";
import { hearBeside } from "./beside.ts";
import { prInput } from "./run-end.ts";
import { deleteWip, deliver, pullBranch, reasonOf, type Push } from "./deliver.ts";
import { issueRef } from "./github.ts";
import { Listener } from "./listen.ts";
import { promptArgsOf } from "./prepare.ts";
import { handOn } from "./queue.ts";
import {
  asTheAgent,
  jobEndsAt,
  pollSteps,
  runScope,
  taskFiles,
  watched,
  type Ears,
  type Heard,
  type RunnerContext,
} from "./runner-context.ts";
import {
  describeStep,
  inputStep,
  JOB_MINUTES,
  nextStep,
  redirectStep,
  sameSubject,
  type Next,
  type Outcome,
  type Step,
} from "./runs.ts";
import { runSetup, SETUP_SCRIPT, skipSetup } from "./setup.ts";
import { readState, runName, writeState, type Result, type RunState } from "./state.ts";
import { endStoppedTask, redirection, stopAgent, stopRun } from "./stop.ts";
import { repoPath, subjectName } from "./subject.ts";
import { afterCloseOf, isFactoryPr, mustReply, preparesCheckout, replyMark, runsSetup } from "./tasks.ts";
import { runAgent, resumable } from "./task-agent.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN, writeMcpConfig } from "./tools/config.ts";
import { startToolServer, taskTools, type ToolHost } from "./tools/server.ts";
import { readJournal, stagedPr } from "./tools/journal.ts";
import { listenOn } from "./warm.ts";
import { headOf, setAgentToken } from "./workspace.ts";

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

/** Shares the run's checkout and the agent's home with the agent's own user, when it has one: the agent works in them. */
async function shareRunFiles(ctx: RunnerContext): Promise<void> {
  if (!ctx.agentUser) return;
  await shareWithAgentUser(ctx.agentUser, [ctx.files.checkout, ctx.home]);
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
  try {
    await pullBranch({
      repo: files.repo,
      checkout: files.checkout,
      as: asTheAgent(ctx),
      subject: step.subject,
      branch: state.branch,
      serverUrl: ctx.serverUrl,
      token,
    });
  } catch (error) {
    return { result: "failed", why: `Pulling ${state.branch} failed: ${reasonOf(error, [token])}` };
  }
  const tracker = ctx.trackers.of(step.subject);
  const view = await tracker.read(step.subject);
  const startedAt = new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString();
  const promptArgs = await promptArgsOf(step, state.branch, {
    gh: ctx.gh,
    trackers: ctx.trackers,
    runs: ctx.runs,
    own: ctx.own,
    subject: step.subject,
    view,
    dir: own.inputs,
  });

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
  const endHearing = hearBeside(ctx, state, step, ears, tools, interrupt, subjects, { commit: head, token });
  const bearer = tools.serve(
    taskTools({
      scope: toolScope,
      token: toolsToken,
      ...(factoryToken ? { factoryToken } : {}),
      ...(step.task === "plan" ? { runs: ctx.runs } : {}),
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
    // The agent starts: a hand-off this task does is taken from here on.
    await takeHandOffs(tracker, state.marks, step, view);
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
    // No call of this task's agent is answered once its task is over.
    tools.serve(undefined);
    // No plan beside starts now; the one at work decides, within its own time, before the boundary.
    await endHearing();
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
    const work = foreign ? undefined : { ...workspace, subject: step.subject, branch: state.branch };
    await endStoppedTask(ctx, state, step, ears.heard, work, discard);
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
  const handOff = handOn(run, state, step, own.journal);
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
