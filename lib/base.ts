// The base around a run: its start (the routing step, agent:working), the
// begin and end of each task (labels, the checklist, the fallback reply), and its settle; the
// run's end, the retry and the stop for a human, is lib/run-end.ts. The runner (lib/runner.ts) sequences the tasks in between, and
// delivers each (lib/deliver.ts); the runs a run starts on other subjects go through their queues
// (lib/queue.ts). State passes from step to step of the job through a file on the runner
// (lib/state.ts); across runs, everything comes from the ticket tracker and the git host.
import type { Trigger } from "./trigger.ts";
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import { handOffBody, pauseTag, readTag, replyTag, type Mark } from "./reply.ts";
import { route } from "./router.ts";
import { marksOn, type ChecklistStep, type PendingMark } from "./pending.ts";
import { handMarksOn, marksOf, startRuns, type Host } from "./queue.ts";
import type { Step } from "./runs.ts";
import { runName, writeState, type BaseContext, type Result, type Run, type RunState } from "./state.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import type { SubjectView, TicketTracker } from "./tracker.ts";
import { isTask, labelOf, TASK_LABELS, tryAgainOf, workOf } from "./tasks.ts";

/** A checklist step's subject, in the run's repo. */
const subjectOf = (run: Run, step: ChecklistStep): SubjectRef => ({ repo: run.subject.repo, key: step.key });

/** The run as the state says it is: the try it does, when its marks ask for a later one. */
export const triedRun = (run: Run, state: Pick<RunState, "tries">): Run =>
  state.tries === undefined ? run : { ...run, try: state.tries };

/**
 * Starts a run on `trigger`: the routing step, then, when it picked a first step, the workspace
 * (`prepare`, which returns the run's branch) and agent:working. A run the factory started itself
 * carries on from its earlier try's checklist, which its pending mark keeps. Writes the run's state, with `startedAt` as when the run began, and returns the router's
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

  const earlier = routed.resumes;
  const before = earlier ? earlier.steps.slice(0, earlier.done) : [];
  // A run does the pending try its subject's marks ask for, not the one it was started as, as the
  // sweep's (F1): tries count per subject (M1).
  const tries = routed.try;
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

/** Starts `step`: its task label on its subject, the others off. */
export async function beginTask(ctx: BaseContext, step: Step): Promise<void> {
  const tracker = ctx.trackers.of(step.subject);
  const label = labelOf(step.task);
  const view = await tracker.read(step.subject);
  for (const other of TASK_LABELS) {
    if (other !== label && view.labels.includes(other)) await tracker.removeLabel(step.subject, other);
  }
  if (!view.labels.includes(label)) await tracker.addLabel(step.subject, label);
}

/**
 * Marks taken the hand-offs the run's marks point at for `step`'s subject, as its task starts its
 * agent: a mark that points at one again then asks for nothing (F2). A run killed or failed before
 * that leaves the hand-off untaken, so the sweep's run, or the next, still does it.
 */
export async function takeHandOffs(
  tracker: TicketTracker,
  marks: PendingMark[] | undefined,
  step: Step,
  view: Pick<SubjectView, "replies">,
): Promise<void> {
  for (const mark of marks ?? []) {
    if (mark.handOff === undefined || mark.subject.key !== step.subject.key) continue;
    const ending = readTag(view.replies.find((r) => r.commentId === mark.handOff)?.body ?? "");
    if (ending.kind !== "handoff" || ending.taken) continue;
    await tracker
      .updateComment(step.subject, mark.handOff, handOffBody(ending.task, ending.note, true))
      .catch((error: unknown) => {
        console.error("Marking the hand-off taken failed:", error);
      });
  }
}

/** The fallback reply of a task that ended without its own: it finished, or it couldn't. */
export function fallbackReply(task: string, result: Result, tries: number): string {
  if (result === "success") return `I've finished ${workOf(task)}.`;
  const after = tries > 1 ? ` after ${String(tries)} tries` : "";
  return `I couldn't finish ${workOf(task)}${after}. ${tryAgainOf(task)}`;
}

/** A task is over: its label comes off its subject, and the checklist ticks it. */
export async function endTask(ctx: BaseContext, state: RunState, step: Step): Promise<void> {
  await ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task));
  state.checklist.done = state.checklist.steps.length;
}

/**
 * Shows a run that ended well, or at a limit, as ended, before the runner listens (lib/runner.ts)
 * and again in its end, where it changes nothing more. A limit: a note of where the run stopped,
 * once, and the subject gets `needs-human`. Either way, agent:working and the task label come off.
 * With a `host`, a done run also starts the runs its hand-offs to other subjects asked for (Q267):
 * at settle, not after the warm window; one started comes off `state.starts`, so the end doesn't
 * start it again. Each part runs even when an earlier one fails; the errors are returned.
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
    const { why } = state.end;
    if (state.pauseNote === undefined)
      state.pauseNote = await attempt(() =>
        tracker.comment(run.subject, pauseBody(why, state.checklist.notes)),
      );
    await attempt(() => tracker.addLabel(run.subject, NEEDS_HUMAN));
  }
  await attempt(() => tracker.removeLabel(run.subject, WORKING));
  const step = state.current ?? state.done.at(-1);
  if (step) await attempt(() => ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task)));
  if (host && state.end?.kind === "done") errors.push(...(await startRuns(ctx, state, host)));
  return errors;
}

/** The note of where a run stopped at a limit (`why`), as settleRun writes it, with `notes` in its tag. */
const pauseBody = (why: string, notes?: string): string =>
  `I've stopped here: ${why}. Reply to carry on.\n\n${pauseTag(notes)}`;

/** The notes a run left at a limit are taken: they come off its pause's note, which stays. */
export async function notesTaken(ctx: BaseContext, run: Run, state: RunState, why: string): Promise<void> {
  if (state.pauseNote === undefined) return;
  await ctx.trackers
    .of(run.subject)
    .updateComment(run.subject, state.pauseNote, pauseBody(why))
    .catch((error: unknown) => {
      console.error("Taking the notes off the stopped run's note failed:", error);
    });
}

/**
 * Wakes a settled run for its next step, on new input while it listened: `needs-human` comes off,
 * as the input lifts it (lib/router.ts), and agent:working goes back on.
 */
export async function wakeRun(ctx: BaseContext, run: Run, state: RunState): Promise<void> {
  const tracker = ctx.trackers.of(run.subject);
  const view = await tracker.read(run.subject);
  if (view.labels.includes(NEEDS_HUMAN)) await tracker.removeLabel(run.subject, NEEDS_HUMAN);
  delete state.pauseNote;
  await tracker.addLabel(run.subject, WORKING);
}
