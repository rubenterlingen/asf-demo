// The base around a run: its start (the routing step, the working comment, agent:working), the
// begin and end of each task (labels, the checklist, the fallback reply), and the run's end (the
// retry, the stop for a human). The runner (lib/runner.ts) sequences the tasks in between, and
// delivers each (lib/deliver.ts); the runs a run starts on other subjects go through their queues
// (lib/queue.ts). State passes from step to step of the job through a file on the runner
// (lib/state.ts); across runs, everything comes from the ticket tracker and the git host.
import { commentsOn } from "./comments.ts";
import type { Trigger } from "./trigger.ts";
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import { changesSince } from "./input.ts";
import {
  checklistLines,
  handledBefore,
  pauseTag,
  replyTag,
  workingBody,
  workingComments,
  type ChecklistStep,
  type Mark,
} from "./reply.ts";
import { route, type RouterContext } from "./router.ts";
import { marksOn } from "./pending.ts";
import { handMarksOn, marksDone, marksOf, queueFor, startRuns, type Host, type Queues } from "./queue.ts";
import { MAX_TRIES, stepName, type Step } from "./runs.ts";
import {
  readState,
  runName,
  writeState,
  type BaseContext,
  type Result,
  type Run,
  type RunEnd,
  type RunState,
} from "./state.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import type { SubjectView } from "./tracker.ts";
import { isFactoryPr, isTask, labelOf, TASK_LABELS, tryAgainOf, workingText, workOf } from "./tasks.ts";

/** A checklist step's subject, in the run's repo. */
const subjectOf = (run: Run, step: ChecklistStep): SubjectRef => ({ repo: run.subject.repo, key: step.key });

/** How the checklist names a step: by its task, and its subject when that isn't the run's. */
const nameFor =
  (run: Run) =>
  (step: ChecklistStep): string =>
    isTask(step.task) ? stepName({ task: step.task, subject: subjectOf(run, step) }, run.subject) : step.task;

/** The run as the state says it is: the try it does, when it took over a working comment's. */
export const triedRun = (run: Run, state: Pick<RunState, "tries">): Run =>
  state.tries === undefined ? run : { ...run, try: state.tries };

/** The working comment's body for the run's state, with `line` on top. */
export const workingNow = (run: Run, state: RunState, line: string): string =>
  workingBody(line, String(run.runId), {
    task: state.current?.task ?? state.checklist.steps.at(-1)?.task ?? "",
    checklist: state.checklist,
    name: nameFor(run),
    tries: state.tries ?? run.try,
  });

/** Rewrites the run's working comment; a comment that's gone stays gone. */
export async function showWorking(ctx: BaseContext, run: Run, state: RunState, line: string): Promise<void> {
  if (state.workingComment === undefined) return;
  const tracker = ctx.trackers.of(run.subject);
  try {
    await tracker.updateComment(run.subject, state.workingComment, workingNow(run, state, line));
  } catch (error) {
    console.error("Updating the working comment failed:", error);
  }
}

/**
 * Starts a run on `trigger`: the routing step, then, when it picked a first step, the workspace
 * (`prepare`, which returns the run's branch), the working comment with its checklist, and
 * agent:working. A run the factory started itself carries on from its earlier try's working
 * comment. Writes the run's state, with `startedAt` as when the run began, and returns the router's
 * line; with no first step it writes none, and the run does nothing more.
 */
export async function beginRun(
  run: Run,
  trigger: Trigger,
  ctx: BaseContext & { host?: Host },
  prepare: (step: Step, view: SubjectView) => Promise<string>,
  startedAt = Date.now(),
): Promise<string> {
  const marks = ctx.queue ? marksOf(ctx, run.subject) : undefined;
  const pending = marks && ctx.queue ? await marks.list(ctx.queue) : undefined;
  const routed = await route(trigger, { ...ctx, ...(pending ? { pending } : {}) });
  if (marks && ctx.host) for (const error of await handMarksOn(marks, routed, ctx.host)) console.error(error);
  const { step } = routed;
  if (!step) return routed.line;
  // The routing step made the subject whose state asked for work the run's (runner/bin/route.ts).
  // When the state changed since, the queue's next run does the work this one picked: its marks
  // stay, the picked subject gets one if it has none, and a run starts in the queue (M2).
  if (routed.subject && routed.subject.key !== run.subject.key) {
    const line = `${routed.line} The routing step picked ${describeSubject(run.subject)}: the queue's next run does this.`;
    if (!marks || !ctx.host || !ctx.queue) return line;
    const picked = routed.subject;
    try {
      if (!marksOn(pending ?? [], picked).length)
        await marks.write({ queue: ctx.queue, subject: picked, try: 1 });
      await ctx.host.startRun(picked, 1, ctx.queue);
    } catch (error) {
      console.error("Starting the queue's next run failed; its marks stay for the sweep:", error);
    }
    return line;
  }
  const tracker = ctx.trackers.of(run.subject);
  const view = await tracker.read(run.subject);
  const stepView =
    step.subject.key === run.subject.key ? view : await ctx.trackers.of(step.subject).read(step.subject);
  const branch = await prepare(step, stepView);

  const earlier = routed.resumes?.checklist;
  const before = earlier ? earlier.steps.slice(0, earlier.done) : [];
  // A run that takes a working comment over does its pending try, not the one it was started as;
  // else the try its subject's marks ask for: tries count per subject (M1).
  const tries = routed.resumes?.tries ?? routed.try;
  const state: RunState = {
    ...(tries !== undefined && tries !== run.try ? { tries } : {}),
    kind: view.kind,
    branch,
    startedAt,
    checklist: { steps: [...before, { task: step.task, key: step.subject.key }], done: before.length },
    done: before.flatMap((s) => (isTask(s.task) ? [{ task: s.task, subject: subjectOf(run, s) }] : [])),
    // What a failed try left for the step it failed at (lib/runner.ts doTasks).
    current: earlier?.notes ? { ...step, note: earlier.notes } : step,
    retroTickets: 0,
    // The queue's other work: the run waiting in the queue when this one ends does it.
    starts: [...(routed.pending ?? [])],
    ...(ctx.queue ? { queue: ctx.queue } : {}),
    ...(routed.consumes ? { marks: routed.consumes } : {}),
  };
  // One run at a time works on a subject, so every working comment there but the one this run
  // carries on from is left over from a run that ended without its end step.
  const comments = commentsOn(tracker, ctx.gh, run.subject);
  for (const left of workingComments(view)) {
    if (left.commentId === routed.resumes?.commentId) continue;
    await comments.delete(left.commentId, left.thread).catch((error: unknown) => {
      console.error("Deleting a leftover working comment failed:", error);
    });
  }
  const body = workingNow(run, state, workingText(step.task));
  try {
    const resumed =
      routed.resumes && (await tracker.updateComment(run.subject, routed.resumes.commentId, body));
    state.workingComment = resumed ? routed.resumes?.commentId : await tracker.comment(run.subject, body);
  } catch (error) {
    console.error("The working comment failed:", error);
  }
  // The notes a run left as it stopped are this step's now: they come off its note, which stays.
  if (routed.paused) {
    const { commentId, text } = routed.paused;
    await tracker
      .updateComment(run.subject, commentId, `${text}\n\n${pauseTag()}`)
      .catch((error: unknown) => {
        console.error("Taking the notes off the stopped run's note failed:", error);
      });
  }
  await tracker.addLabel(run.subject, WORKING);
  // A ticket a person started with a task label stays the factory's once that label comes off.
  if (view.kind === "ticket" && !view.labels.includes("agent")) await tracker.addLabel(run.subject, "agent");
  await writeState(ctx.stateFile, state);
  return routed.line;
}

/**
 * How far before its first read a task counts as started. GitHub can answer a read without a
 * comment saved a moment before it, so input from just before the read isn't counted as handled.
 */
export const READ_MARGIN_MS = 5000;

/** The tag that ends each of a task's replies. */
export const taskTag = (run: Run, task: string, startedAt: string, mark: Mark | null): string =>
  replyTag({ run: runName(run), startedAt, mark, task, tries: run.try });

/** Starts `step`: its task label on its subject, the others off, and the checklist shows it at work. */
export async function beginTask(ctx: BaseContext, run: Run, state: RunState, step: Step): Promise<void> {
  const tracker = ctx.trackers.of(step.subject);
  const label = labelOf(step.task);
  const view = await tracker.read(step.subject);
  for (const other of TASK_LABELS) {
    if (other !== label && view.labels.includes(other)) await tracker.removeLabel(step.subject, other);
  }
  if (!view.labels.includes(label)) await tracker.addLabel(step.subject, label);
  // A step a failed try left marked starts again.
  const at = state.checklist.steps[state.checklist.done];
  if (at?.end === "failed") delete at.end;
  await showWorking(ctx, run, state, workingText(step.task));
}

/** The fallback reply of a task that ended without its own: it finished, or it couldn't. */
export function fallbackReply(task: string, result: Result, tries: number): string {
  if (result === "success") return `I've finished ${workOf(task)}.`;
  const after = tries > 1 ? ` after ${String(tries)} tries` : "";
  return `I couldn't finish ${workOf(task)}${after}. ${tryAgainOf(task)}`;
}

/** A task is over: its label comes off its subject, and the checklist ticks it. */
export async function endTask(ctx: BaseContext, run: Run, state: RunState, step: Step): Promise<void> {
  await ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task));
  state.checklist.done = state.checklist.steps.length;
}

/**
 * Shows a run that ended well, or at a limit, as ended, before the runner listens (lib/runner.ts)
 * and again in its end, where it changes nothing more. Done: the working comment goes. A limit: the
 * working comment becomes the note of where the run stopped, and the subject gets `needs-human`.
 * Either way, the labels come off. With a `host`, a done run also starts the runs its hand-offs to
 * other subjects asked for (Q267): at settle, not after the warm window; one started comes off
 * `state.starts`, so the end doesn't start it again. Each part runs even when an earlier one
 * fails; the errors are returned.
 */
export async function settleRun(
  ctx: BaseContext,
  run: Run,
  state: RunState,
  host?: Host,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const attempt = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      errors.push(error);
      return undefined;
    }
  };
  const tracker = ctx.trackers.of(run.subject);
  if (state.end?.kind === "limit") {
    // What the run left for its next step stays with the note, for the plan that carries on.
    const body = pauseBody(run, state, state.end.why, state.checklist.notes);
    const kept =
      state.workingComment !== undefined &&
      (await attempt(() => tracker.updateComment(run.subject, state.workingComment ?? 0, body)));
    if (!kept) state.workingComment = await attempt(() => tracker.comment(run.subject, body));
    await attempt(() => tracker.addLabel(run.subject, NEEDS_HUMAN));
  } else if (state.workingComment !== undefined) {
    const id = state.workingComment;
    const deleted = await attempt(async () => {
      await commentsOn(tracker, ctx.gh, run.subject).delete(id);
      return true;
    });
    if (deleted) delete state.workingComment;
  }
  await attempt(() => tracker.removeLabel(run.subject, WORKING));
  const step = state.current ?? state.done.at(-1);
  if (step) await attempt(() => ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task)));
  if (host && state.end?.kind === "done") errors.push(...(await startRuns(ctx, state, host)));
  return errors;
}

/** The note of where a run stopped at a limit (`why`), as settleRun writes it, with `notes` in its tag. */
const pauseBody = (run: Run, state: RunState, why: string, notes?: string): string =>
  `I've stopped here: ${why}. Reply to carry on.\n\n${checklistOf(run, state)}\n\n${pauseTag(notes)}`;

/** The notes a run left at a limit are taken: they come off its pause's note, which stays. */
export async function notesTaken(ctx: BaseContext, run: Run, state: RunState, why: string): Promise<void> {
  if (state.workingComment === undefined) return;
  await ctx.trackers
    .of(run.subject)
    .updateComment(run.subject, state.workingComment, pauseBody(run, state, why))
    .catch((error: unknown) => {
      console.error("Taking the notes off the stopped run's note failed:", error);
    });
}

/**
 * Wakes a settled run for its next step, on new input while it listened: `needs-human` comes off,
 * as the input lifts it (lib/router.ts), and agent:working and a working comment go back on.
 */
export async function wakeRun(ctx: BaseContext, run: Run, state: RunState): Promise<void> {
  const tracker = ctx.trackers.of(run.subject);
  const view = await tracker.read(run.subject);
  if (view.labels.includes(NEEDS_HUMAN)) await tracker.removeLabel(run.subject, NEEDS_HUMAN);
  const task = state.current?.task;
  try {
    state.workingComment = await tracker.comment(
      run.subject,
      workingNow(run, state, task ? workingText(task) : ""),
    );
  } catch (error) {
    console.error("The working comment failed:", error);
    delete state.workingComment;
  }
  await tracker.addLabel(run.subject, WORKING);
}

/**
 * Ends the run, after a success, a limit, a failure or a cancellation; each part runs even when an
 * earlier one fails, and the errors are returned, so the caller can fail the step.
 *
 * - Done: settled (settleRun), and the other subjects a task handed off to get their runs.
 * - A limit: settled.
 * - Stopped by a person: the working comment and the labels go.
 * - A failure that isn't the last try: the working comment and the labels stay for the next try,
 *   which this end starts, and which carries on from the checklist's first step not done.
 * - The last try's failure, a cancellation, or a retry that can't be started: the working comment
 *   becomes the fallback reply, which leaves the input unanswered; after a failure, `needs-human`.
 *
 * However it ends, `state.starts` get their runs, one per queue (startRuns): the hand-offs, and the
 * queue's work the routing step found beside the run's first step, which no run would do else.
 */
export async function endRun(
  ctx: BaseContext,
  started: Run,
  host: Host,
  job: { cancelled?: boolean; ranTasks?: boolean } = { ranTasks: true },
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const attempt = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      errors.push(error);
      return undefined;
    }
  };
  const state = await readState(ctx.stateFile);
  // Without state, the routing step started nothing.
  if (!state) return errors;
  const run = triedRun(started, state);
  const tracker = ctx.trackers.of(run.subject);
  // A run that stopped without its end: a cancel the job's signal recorded is a cancel (M3); one
  // whose tasks ran and stopped is a failure. One that can't be told apart, as one stopped before
  // its tasks ran, keeps its marks and its working comment for the sweep, rather than retry blindly.
  if (!state.end && !job.cancelled && !job.ranTasks) {
    console.log("The run stopped before its tasks, and why is unknown: its marks stay, for the sweep.");
    errors.push(...(await startRuns(ctx, state, host)));
    return errors;
  }
  const end: RunEnd = state.end ?? {
    kind: "failed",
    result: job.cancelled ? "cancelled" : "failed",
    why: job.cancelled ? "the job was cancelled" : "the run stopped without its end",
  };
  const finish = async () => {
    const queues = await attempt(() => marksDone(ctx, run, state));
    errors.push(...(await startRuns(ctx, state, host, queues)));
  };
  const step = state.current ?? state.done.at(-1);
  const comments = commentsOn(tracker, ctx.gh, run.subject);

  const labelsOff = async () => {
    await attempt(() => tracker.removeLabel(run.subject, WORKING));
    if (step)
      await attempt(() => ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task)));
  };

  // A person stopped the run, and its reply said what it did: nothing more starts on its subject,
  // but the queue's other work, and the hand-offs, still get their runs.
  if (end.kind === "stopped") {
    if (state.workingComment !== undefined) await attempt(() => comments.delete(state.workingComment ?? 0));
    await labelsOff();
    await finish();
    return errors;
  }

  if (end.kind === "limit") {
    errors.push(...(await settleRun(ctx, run, state)));
    await finish();
    return errors;
  }

  if (end.kind === "done") {
    errors.push(...(await settleRun(ctx, run, state)));
    // Input on a ticket's PR since its run's last task boundary, or on the run's own subject, that
    // no task answered came while it worked: the run waiting behind this one may find it, but a
    // safety net starts a run for it all the same.
    const pr =
      state.kind === "ticket" ? await attempt(() => unansweredPr(ctx, run, state.branch)) : undefined;
    const own = await attempt(() => unanswered(ctx, run.subject));
    for (const subject of [pr, own ? run.subject : undefined]) {
      if (subject && !state.starts.some((s) => s.key === subject.key)) state.starts.push(subject);
    }
    await finish();
    return errors;
  }

  // A failure: the next try carries on from the checklist, unless this was the last, or the job was cancelled by hand.
  if (end.why) console.error(`The run failed: ${end.why}`);
  if (end.result !== "cancelled" && run.try < MAX_TRIES) {
    const retried = await attempt(async () => {
      // The retry's own try is on the comment, for a run that takes it over first, and on its
      // mark, written before the retry starts: a retry that GitHub cancels, or that fails to
      // start, is done by the queue's next run, or the sweep's.
      state.tries = run.try + 1;
      await showWorking(ctx, run, state, "Something went wrong: I'm trying again…");
      const queue = await queueFor(ctx, run.subject);
      await marksOf(ctx, run.subject)?.write({ queue, subject: run.subject, try: run.try + 1 });
      return queue;
    });
    if (retried) {
      const queues: Queues = (await attempt(() => marksDone(ctx, run, state))) ?? (new Map() as Queues);
      // The retry routes for its whole queue: the queue's other work is its too.
      queues.set(retried, { subject: run.subject, try: run.try + 1 });
      const failed = await startRuns(ctx, state, host, queues);
      errors.push(...failed);
      console.log(`Started try ${String(run.try + 1)} on ${describeSubject(run.subject)}.`);
      return errors;
    }
  }
  const task = step?.task ?? "this";
  const tag = taskTag(run, task, new Date(state.startedAt - READ_MARGIN_MS).toISOString(), "failed");
  const body = `${fallbackReply(task, end.result === "success" ? "failed" : end.result, run.try)}\n\n${tag}`;
  if (state.workingComment !== undefined) await attempt(() => comments.delete(state.workingComment ?? 0));
  await attempt(() =>
    (step ? ctx.trackers.of(step.subject) : tracker).comment(step?.subject ?? run.subject, body),
  );
  if (end.result !== "cancelled") await attempt(() => tracker.addLabel(run.subject, NEEDS_HUMAN));
  await labelsOff();
  // The run's own subject waits for a human, or the person who cancelled it; the queue's other
  // work, and the hand-offs, don't.
  await finish();
  return errors;
}

/**
 * The open PR from a ticket run's branch, as `unhandled` when it has human input no reply has
 * handled: input on that PR waits for the ticket's run, which reads it at each task boundary. As
 * `moved` when its head moved since the factory's last review of it, whoever pushed (Q240).
 */
export async function prInput(
  ctx: RouterContext,
  run: Run,
  branch: string,
): Promise<{ unhandled?: SubjectRef; moved?: SubjectRef }> {
  const { repo } = run.subject;
  const open = (await ctx.gh.pullsFrom(repo, branch)).find((p) => p.open && isFactoryPr(p, ctx.appLogin));
  if (!open) return {};
  const pr = { repo, key: String(open.number) };
  const view = await ctx.trackers.of(pr).read(pr);
  const reviewed = view.conversation.filter((e) => e.kind === "review" && e.byApp && e.commit).at(-1)?.commit;
  return {
    ...(changesSince(handledBefore(view), view.snapshot).length ? { unhandled: pr } : {}),
    ...(reviewed && reviewed !== open.headOid ? { moved: pr } : {}),
  };
}

/** The open PR from a ticket run's branch, when it has human input no reply has handled. */
export const unansweredPr = async (
  ctx: RouterContext,
  run: Run,
  branch: string,
): Promise<SubjectRef | undefined> => (await prInput(ctx, run, branch)).unhandled;

/** Whether an open subject has human input no reply has handled. */
async function unanswered(ctx: RouterContext, subject: SubjectRef): Promise<boolean> {
  const view = await ctx.trackers.of(subject).read(subject);
  return view.open && changesSince(handledBefore(view), view.snapshot).length > 0;
}

/** The run's checklist as Markdown, nothing at work: for the note of where it stopped, and a stop's reply. */
export const checklistOf = (run: Run, state: RunState): string =>
  checklistLines(state.checklist, nameFor(run), false);
