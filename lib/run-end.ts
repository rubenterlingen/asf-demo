// The run's end (runner/bin/end.ts): what becomes of a run once it stopped, however it stopped,
// as its state file and the job's record of a cancel say: settled, retried, stopped for a human,
// or stopped by a person; and the runs its end starts. Split from the base (lib/base.ts), whose
// start, task boundaries and settle it builds on.
import { commentsOn } from "./comments.ts";
import { changesSince } from "./input.ts";
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import { handledBefore } from "./reply.ts";
import type { RouterContext } from "./router.ts";
import { fallbackReply, READ_MARGIN_MS, settleRun, showWorking, taskTag, triedRun } from "./base.ts";
import { marksDone, marksOf, marksStopped, queueFor, startRuns, type Host, type Queues } from "./queue.ts";
import { MAX_TRIES } from "./runs.ts";
import { readState, type BaseContext, type Run, type RunEnd } from "./state.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { isFactoryPr, labelOf } from "./tasks.ts";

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
  // A run that stopped without its end: a person's cancel the job recorded is a cancel (M3); any
  // other stop, before its tasks too, as an install that fails, or the job's timeout, is a failed
  // try, which counts toward the subject's tries (F1, F5).
  const end: RunEnd = state.end ?? {
    kind: "failed",
    result: job.cancelled ? "cancelled" : "failed",
    why: job.cancelled
      ? "the job was cancelled"
      : job.ranTasks
        ? "the run stopped without its end"
        : "the run stopped before its tasks",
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
    await attempt(() => marksStopped(ctx, run, state));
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
  // The run's own subject waits for a human, or the person who cancelled it, whose cancel clears
  // its marks as a stop does; the queue's other work, and the hand-offs, don't wait.
  if (end.result === "cancelled") await attempt(() => marksStopped(ctx, run, state));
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
