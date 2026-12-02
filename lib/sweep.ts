// The sweep (Q322): a scheduled job every 30 minutes that picks up what no run took. A queue with
// a pending mark older than SWEEP_MINUTES and no active run gets one run, as a killed job leaves its
// marks; a subject left with agent:working and no active run in its queue gets it off. It reads
// marks, runs and labels, and checks nothing out: seconds.
import type { Host } from "./queue.ts";
import type { GitHub } from "./github.ts";
import { WORKING } from "./labels.ts";
import { olderThan, type PendingMarks } from "./pending.ts";
import { describeSubject, type SubjectRef, type TargetRepo } from "./subject.ts";
import { queueOf } from "./tasks.ts";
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
  const byQueue = new Map<string, SubjectRef>();
  for (const mark of await ctx.marks.list()) {
    if (byQueue.has(mark.queue) || !olderThan(mark, SWEEP_MINUTES, ctx.now)) continue;
    byQueue.set(mark.queue, mark.subject);
  }
  for (const [queue, subject] of byQueue) {
    if (active.has(queue)) {
      lines.push(`Left ${queue}: a run is active there.`);
      continue;
    }
    await ctx.host.startRun(subject, 1, queue);
    lines.push(
      `Started a run in ${queue}, for marks left there since before ${String(SWEEP_MINUTES)} minutes.`,
    );
  }
  if (!lines.length) lines.push("Nothing to sweep.");
  return lines;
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
