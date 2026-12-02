// A run's work for other subjects, through their queues: the pending marks it writes, moves and
// deletes (lib/pending.ts), the hand-offs its tasks make, and the runs it starts on the host, one
// per queue. The base calls it at a run's start, settle and end (lib/base.ts); the runner, as a
// task hands off (lib/runner.ts).
import { marksOn, refMarks, type NewMark, type PendingMark, type PendingMarks } from "./pending.ts";
import type { Routed } from "./router.ts";
import { staysInRun, type Step } from "./runs.ts";
import type { BaseContext, Run, RunState, Start } from "./state.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { queueOf, type TaskName } from "./tasks.ts";
import { handOffBody } from "./reply.ts";
import { handOffs } from "./tools/journal.ts";

/** The host the factory's runs run on, as the core reaches it: how to start one. */
export type Host = {
  /**
   * Starts a run of the factory on `subject`, as try `tryNumber`, in the subject's `queue`
   * (lib/tasks.ts queueOf): a resume, as the router reads it, unless `trigger` gives the trigger
   * it starts on, as JSON (lib/trigger.ts triggerJson), as for a run requeued from another queue.
   */
  startRun: (subject: SubjectRef, tryNumber: number, queue: string, trigger?: string) => Promise<void>;
};

/** The queues a run starts runs in, each with the subject and try its dispatch names. */
export type Queues = Map<string, { subject: SubjectRef; try: number }>;

/** The target repo's pending marks, as the context's client writes them; none without a writer. */
export const marksOf = (ctx: BaseContext, subject: SubjectRef): PendingMarks | undefined =>
  ctx.markWriter === undefined ? undefined : refMarks(ctx.gh, subject.repo, ctx.markWriter);

/** A mark as a new one, in `queue`. */
const anew = (mark: PendingMark, queue = mark.queue): NewMark => ({
  queue,
  subject: mark.subject,
  try: mark.try,
  ...(mark.trigger ? { trigger: mark.trigger } : {}),
  ...(mark.handOff === undefined ? {} : { handOff: mark.handOff }),
  ...(mark.checklist ? { checklist: mark.checklist } : {}),
});

/**
 * Does what routing decided for the marks right away: a mark whose subject waits in another queue
 * moves there (written there, then deleted here), as does the trigger of a run `requeued`, and a
 * spent mark is deleted. The queues marks moved to get a run each. Returns the errors.
 */
export async function handMarksOn(
  marks: PendingMarks,
  routed: Routed,
  host: Host,
  requeued?: NewMark,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const queues = new Map<string, SubjectRef>();
  for (const { mark, queue } of routed.moves ?? []) {
    try {
      await marks.write(anew(mark, queue));
      queues.set(queue, mark.subject);
      await marks.remove(mark);
      console.log(`Moved the mark on ${describeSubject(mark.subject)} to ${queue}.`);
    } catch (error) {
      errors.push(error);
    }
  }
  if (requeued && !queues.has(requeued.queue)) {
    try {
      await marks.write(requeued);
      queues.set(requeued.queue, requeued.subject);
    } catch (error) {
      errors.push(error);
    }
  }
  for (const mark of routed.spent ?? [])
    await marks.remove(mark).catch((error: unknown) => errors.push(error));
  for (const [queue, subject] of queues)
    await host.startRun(subject, 1, queue).catch((error: unknown) => errors.push(error));
  return errors;
}

/**
 * Hands on `state.starts`: each gets a pending mark in its subject's queue, unless a plain mark is
 * there already, and comes off; a hand-off's points at the App's comment there that holds its task
 * and instruction (M4, F2); then each of those
 * queues, and the queues in `also`, gets a run, as try 1, one per queue: GitHub keeps one run
 * waiting per queue, and that run routes for every subject and mark in it. Whenever a hand-off
 * comes, its queue gets a run (L1). One whose mark failed stays for the end to try again; a run
 * that fails to start leaves its mark for the sweep.
 */
export async function startRuns(
  ctx: BaseContext,
  state: RunState,
  host: Host,
  also: Queues = new Map(),
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const queues: Queues = new Map(also);
  const left: Start[] = [];
  const listed = new Map<string, PendingMark[]>();
  for (const start of state.starts) {
    try {
      const queue = await queueFor(ctx, start);
      const subject = { repo: start.repo, key: start.key };
      const marks = marksOf(ctx, subject);
      if (marks) {
        const there = listed.get(queue) ?? (await marks.list(queue));
        listed.set(queue, there);
        if (start.task) {
          // The hand-off's task and instruction go in the App's own comment there, which its mark
          // points at (F2): once, should the mark fail and the end try again.
          start.handOff ??= await ctx.trackers
            .of(subject)
            .comment(subject, handOffBody(start.task, start.note));
          there.push(await marks.write({ queue, subject, try: 1, handOff: start.handOff }));
        } else if (!marksOn(there, subject).length) {
          there.push(await marks.write({ queue, subject, try: 1 }));
        }
      }
      if (!queues.has(queue)) queues.set(queue, { subject, try: 1 });
    } catch (error) {
      errors.push(error);
      left.push(start);
    }
  }
  state.starts = left;
  for (const [queue, { subject, try: tryNumber }] of queues) {
    try {
      await host.startRun(subject, tryNumber, queue);
      console.log(`Started a run on ${describeSubject(subject)}, in ${queue}.`);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

/**
 * The run's work is done, or handed on as a new mark: the marks it did the work of go. Then the
 * queue it waited in gets a run when marks are left there, as ones that came while it worked.
 */
export async function marksDone(ctx: BaseContext, run: Run, state: RunState): Promise<Queues> {
  const marks = marksOf(ctx, run.subject);
  const queues: Queues = new Map();
  if (!marks) return queues;
  for (const mark of state.marks ?? []) await marks.remove(mark);
  delete state.marks;
  // Only a run that read its queue's marks took its share of them: one without a queue leaves
  // them to the run that routes them.
  if (state.queue === undefined) return queues;
  const [left] = await marks.list(state.queue);
  if (left) queues.set(state.queue, { subject: left.subject, try: 1 });
  return queues;
}

/**
 * A director stopped the run's work, by a stop or a cancel (F3): the marks in its queue on the
 * subjects it worked on go too, those that came while it worked included, so no run, nor the
 * sweep, starts that work again. The queue's other subjects' marks stay.
 */
export async function marksStopped(ctx: BaseContext, run: Run, state: RunState): Promise<void> {
  const marks = marksOf(ctx, run.subject);
  if (!marks || state.queue === undefined) return;
  const stopped = new Set([run.subject.key, ...state.checklist.steps.map((s) => s.key)]);
  for (const mark of await marks.list(state.queue))
    if (stopped.has(mark.subject.key)) await marks.remove(mark);
}

/** The queue `subject`'s runs wait in, as its tracker shows the subject. */
export async function queueFor(ctx: BaseContext, subject: SubjectRef): Promise<string> {
  const view = await ctx.trackers.of(subject).read(subject);
  return queueOf(subject, view, ctx.appLogin);
}

/**
 * Takes the hand-offs `step`'s task wrote in its `journal`: the last that stays in the run is its
 * next step, returned; each other subject's run gets the hand-off's task and instruction on its
 * mark (M4), through `state.starts`.
 */
export function handOn(run: Run, state: RunState, step: Step, journal: string): Step | undefined {
  let handOff: Step | undefined;
  for (const { task, on, instruction } of handOffs(journal)) {
    const target: SubjectRef = on ? { repo: step.subject.repo, key: on } : step.subject;
    const next = { task: task as TaskName, subject: target, ...(instruction ? { note: instruction } : {}) };
    if (staysInRun(run.subject, step.subject, next)) handOff = next;
    // Another subject's run gets the hand-off's task and instruction on its mark (M4).
    else state.starts.push({ ...target, task: next.task, ...(instruction ? { note: instruction } : {}) });
  }
  return handOff;
}
