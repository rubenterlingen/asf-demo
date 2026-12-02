// The sweep (Q322): a scheduled job every 30 minutes that picks up what no run took. A queue with
// a pending mark older than SWEEP_MINUTES and no active run gets one run, as a killed job leaves its
// marks; a subject left with agent:working and no active run in its queue gets it off. Each pickup
// is a try of its subject (F1): its marks ask for the next, and after the last the subject gets
// the last failure's reply and needs-human, and its marks go. It reads marks, runs and labels, and
// checks nothing out: seconds.
import { fallbackReply } from "./base.ts";
import { commentsOn } from "./comments.ts";
import type { Host } from "./queue.ts";
import type { GitHub } from "./github.ts";
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import { olderThan, type PendingMark, type PendingMarks } from "./pending.ts";
import { replyTag, workingComments } from "./reply.ts";
import { MAX_TRIES } from "./runs.ts";
import { describeSubject, type SubjectRef, type TargetRepo } from "./subject.ts";
import { isTask, labelOf, queueOf } from "./tasks.ts";
import type { Trackers } from "./trackers.ts";

/** How long a mark waits before the sweep starts a run for its queue, in minutes. */
export const SWEEP_MINUTES = 15;

export type SweepContext = {
  gh: GitHub;
  trackers: Trackers;
  appLogin: string;
  repo: TargetRepo;
  marks: PendingMarks;
  host: Host;
  /** The queues with a run that isn't completed: one waits there, or works. */
  activeQueues: () => Promise<Set<string>>;
  now?: number;
};

/** Sweeps the repo: what it did, as lines for the log. */
export async function sweep(ctx: SweepContext): Promise<string[]> {
  const lines: string[] = [];
  const active = await ctx.activeQueues();
  // A stale agent:working first: a run the sweep starts puts it back on.
  for (const subject of await working(ctx)) {
    const view = await ctx.trackers.of(subject).read(subject);
    const queue = queueOf(subject, view, ctx.appLogin);
    if (active.has(queue)) continue;
    await ctx.trackers.of(subject).removeLabel(subject, WORKING);
    lines.push(`Took the stale ${WORKING} off ${describeSubject(subject)}: no run is active in ${queue}.`);
  }
  const byQueue = new Map<string, PendingMark[]>();
  for (const mark of await ctx.marks.list()) {
    if (!olderThan(mark, SWEEP_MINUTES, ctx.now)) continue;
    byQueue.set(mark.queue, [...(byQueue.get(mark.queue) ?? []), mark]);
  }
  for (const [queue, aged] of byQueue) {
    if (active.has(queue)) {
      lines.push(`Left ${queue}: a run is active there.`);
      continue;
    }
    let first: SubjectRef | undefined;
    for (const subject of subjectsOf(aged)) {
      const marks = aged.filter((m) => m.subject.key === subject.key);
      const next = Math.max(...marks.map((m) => m.try)) + 1;
      if (next > MAX_TRIES) {
        lines.push(await giveUp(ctx, subject, marks));
        continue;
      }
      for (const mark of marks) {
        await ctx.marks.write({
          queue: mark.queue,
          subject: mark.subject,
          try: next,
          ...(mark.trigger ? { trigger: mark.trigger } : {}),
          ...(mark.handOff === undefined ? {} : { handOff: mark.handOff }),
        });
        await ctx.marks.remove(mark);
      }
      first ??= subject;
    }
    if (!first) continue;
    await ctx.host.startRun(first, 1, queue);
    lines.push(
      `Started a run in ${queue}, for marks left there since before ${String(SWEEP_MINUTES)} minutes.`,
    );
  }
  if (!lines.length) lines.push("Nothing to sweep.");
  return lines;
}

/** The marks' subjects, once each, in the marks' order. */
const subjectsOf = (marks: PendingMark[]): SubjectRef[] =>
  marks.filter((m, i) => marks.findIndex((n) => n.subject.key === m.subject.key) === i).map((m) => m.subject);

/**
 * The last try of `subject` was a pickup that came to nothing: its leftover working comment gives
 * way to the last failure's reply, which leaves the input unanswered, the subject gets needs-human,
 * its labels of work come off, and its `marks` go.
 */
async function giveUp(ctx: SweepContext, subject: SubjectRef, marks: PendingMark[]): Promise<string> {
  const tracker = ctx.trackers.of(subject);
  const view = await tracker.read(subject);
  const left = workingComments(view);
  const task = [...left].reverse().find((c) => c.task)?.task ?? undefined;
  const comments = commentsOn(tracker, ctx.gh, subject);
  for (const comment of left) await comments.delete(comment.commentId, comment.thread);
  const work = task ?? "this";
  const tag = replyTag({
    run: "sweep",
    startedAt: marks[0]?.createdAt ?? new Date().toISOString(),
    mark: "failed",
    task: work,
    tries: MAX_TRIES,
  });
  await tracker.comment(subject, `${fallbackReply(work, "failed", MAX_TRIES)}\n\n${tag}`);
  await tracker.addLabel(subject, NEEDS_HUMAN);
  await tracker.removeLabel(subject, WORKING);
  if (task && isTask(task)) await tracker.removeLabel(subject, labelOf(task));
  for (const mark of marks) await ctx.marks.remove(mark);
  return `Gave up on ${describeSubject(subject)}: its runs came to nothing ${String(MAX_TRIES)} times.`;
}

/** The open tickets and PRs with agent:working. */
async function working(ctx: SweepContext): Promise<SubjectRef[]> {
  return (await ctx.gh.openWith(ctx.repo, WORKING)).map((number) => ({
    repo: ctx.repo,
    key: String(number),
  }));
}

/**
 * The queue a run's title names, as factory-events.yml's run-name ends: `… · <queue>`; none for a
 * title without one.
 */
export const queueOfTitle = (title: string): string | undefined => {
  const match = /^factory · .+ · try \d+ · (\S+)$/.exec(title);
  return match?.[1];
};
