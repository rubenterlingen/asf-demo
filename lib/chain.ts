// The chain guard's count: how often the factory ran on a subject with no human in between. The
// router stops a run past the limit; a run's cleanup retries a failed run only below it.
import type { GitHub } from "./github.ts";
import type { SubjectView } from "./tracker.ts";
import { readTag, runsSinceInput } from "./reply.ts";
import { hasRunReplied, type TaskRun } from "./runs.ts";
import type { SubjectRef } from "./subject.ts";
import { guarded } from "./tasks.ts";

/** How often the factory may run on a subject with no human input in between. */
export const CHAIN_LIMIT = 3;

/**
 * The runs since the last human input, or on a PR since the last push by someone other than the
 * App: that push isn't input, but a human was there. They are the runs that replied, with the
 * quiet tries before each, and the quiet tries before each run in `atWork`, which hasn't replied
 * yet. When GitHub can't say who pushed, the count starts at the input, so the guard trips no
 * later than it would. The runs of a task the guard doesn't count (lib/tasks.ts) are left out.
 */
export async function chainRuns(
  gh: GitHub,
  subject: SubjectRef,
  view: SubjectView,
  appLogin: string,
  atWork: TaskRun[],
): Promise<number> {
  let pushedAt: number | undefined;
  if (view.kind === "pr" && view.headRef) {
    try {
      pushedAt = await gh.lastPushAt(subject.repo, view.headRef, appLogin);
    } catch (error) {
      console.error("Who pushed last is unknown:", error);
    }
  }
  const quiet = atWork
    .filter((run) => guarded(run.task) && !hasRunReplied(view, run))
    .reduce((sum, run) => sum + run.try - 1, 0);
  const counted = view.replies.filter((reply) => {
    const ending = readTag(reply.body);
    return ending.kind !== "reply" || guarded(ending.tag.task);
  });
  return runsSinceInput({ replies: counted }, view.snapshot, pushedAt) + quiet;
}
