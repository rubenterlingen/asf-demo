// The chain guard's count: how often the factory ran on a subject with no human in between. The
// router stops a run past the limit; a run's cleanup retries a failed run only below it.
import type { GitHub, SubjectView } from "./github.ts";
import { runsSinceInput } from "./reply.ts";
import type { SubjectRef } from "./subject.ts";

/** How often the factory may run on a subject with no human input in between. */
export const CHAIN_LIMIT = 3;

/**
 * The runs that replied since the last human input, or on a PR since the last push by someone
 * other than the App: that push isn't input, but a human was there. When GitHub can't say who
 * pushed, the count starts at the input, so the guard trips no later than it would.
 */
export async function chainRuns(
  gh: GitHub,
  subject: SubjectRef,
  view: SubjectView,
  appLogin: string,
): Promise<number> {
  let pushedAt: number | undefined;
  if (view.kind === "pr" && view.headRef) {
    try {
      pushedAt = await gh.lastPushAt(subject.repo, view.headRef, appLogin);
    } catch (error) {
      console.error("Who pushed last is unknown:", error);
    }
  }
  return runsSinceInput(view, view.snapshot, pushedAt);
}
