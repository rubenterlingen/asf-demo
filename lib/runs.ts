// A run: one or more tasks on one subject, one after the other in one job. The router picks the
// first task; after each, a hand-off or the rules below pick the next, until a task ends without a
// hand-off. The limits here replace the old chain guard: a run that reaches one stops at the next
// task boundary and waits for a human. Host-agnostic: nothing here knows where the run runs.
import { describeSubject, type SubjectRef } from "./subject.ts";
import { nameOf, type TaskName } from "./tasks.ts";

/** How long a whole run may take, in minutes: a task starts only inside it, and stops at its end. */
export const RUN_MINUTES = 60;

/**
 * How long the job may take, in minutes, the run's tasks and its listening after them (lib/runner.ts)
 * included: none starts past it, and its end gets the rest of the job's time (JOB_TIMEOUT_MINUTES).
 */
export const JOB_MINUTES = 90;

/**
 * The job's own timeout, in minutes: factory.yml's `timeout-minutes` on the factory job, which
 * test/runs.test.ts holds equal to this. The runner stops at JOB_MINUTES, so a cancel near this is
 * the timeout's, not a person's (`cancelledByPerson`).
 */
export const JOB_TIMEOUT_MINUTES = 100;

/** How long before the job's timeout a cancel stops counting as a person's, in minutes. */
const TIMEOUT_MARGIN_MINUTES = 5;

/**
 * Whether a cancel that reached the job at `at` was a person's, for a job that started at
 * `jobStarted`, both in ms. The runner never works past JOB_MINUTES, so a cancel within a margin of
 * the job's own timeout (JOB_TIMEOUT_MINUTES) is the timeout's, which is a failed try (F5).
 */
export const cancelledByPerson = (at: number, jobStarted: number): boolean =>
  at - jobStarted < (JOB_TIMEOUT_MINUTES - TIMEOUT_MARGIN_MINUTES) * 60_000;

/** How many tries a run gets: a failed one starts the next itself, until the last. */
export const MAX_TRIES = 3;

/** One task of a run, on its subject: the run's own, or the PR or ticket a hand-off moved it to. */
export type Step = {
  task: TaskName;
  subject: SubjectRef;
  /**
   * A plan redirected the run to this step (Q272): what it stopped, and the person's instruction, as
   * its prompt is told.
   */
  interrupted?: string;
  /** What a plan left for this step: a carry_on's note, or a hand-off's instruction. */
  note?: string;
};

/** A step the run has done, with what it did. */
export type DoneStep = Step & {
  /** The task pushed commits: a fix, which a second review may follow. */
  pushed?: boolean;
  /** A plan stopped the task before it finished: its work, if any, went to `agent/<key>-wip`, never the run's branch. */
  stopped?: boolean;
  /** The agent's session, which the same task right after it carries on (Q229). */
  session?: string;
};

/** What a task did, as the runner reads it after the task succeeded. */
export type Outcome = {
  /**
   * The task's `hand_off` to a task on the run's subject or its own: the run goes on with it. A
   * hand-off to another subject starts that subject's own run instead, as this one ends.
   */
  handOff?: Step;
  /** It pushed new commits. */
  pushed: boolean;
  /** The PR it opened, updated or pushed to, as implement, a retro and plan on a PR do: a review of it follows. */
  pr?: SubjectRef;
};

/** What the run does after a task: the next step, its end, or a limit. */
export type Next = { step: Step } | { end: true } | { limit: string };

export const sameSubject = (a: SubjectRef, b: SubjectRef): boolean =>
  a.key === b.key && a.repo.owner === b.repo.owner && a.repo.name === b.repo.name;

/** A step as the checklist names it: its task, and its subject when that isn't the run's own. */
export const stepName = (step: Step, run: SubjectRef): string =>
  sameSubject(step.subject, run) ? nameOf(step.task) : `${nameOf(step.task)} on ${refOf(step.subject)}`;

const refOf = (subject: SubjectRef) => (/^\d+$/.test(subject.key) ? `#${subject.key}` : subject.key);

/**
 * Why `step` may not run after `done`, or undefined when it may. No task finishes twice on a subject
 * in a run, and each restarts at most once: after a plan stopped it, or redirected the run to it. The
 * one exception is the review-fix round: a second review after the first, when the PR's head
 * `moved` since, or a task pushed a fix in between.
 */
export function repeatLimit(done: readonly DoneStep[], step: Step, moved = false): string | undefined {
  const runs = done.filter((d) => d.task === step.task && sameSubject(d.subject, step.subject));
  const [first] = runs;
  if (!first) return undefined;
  if (runs.length > 1) {
    return step.task === "review" && !runs.some((d) => d.stopped)
      ? "the run had its one review-fix round"
      : `${nameOf(step.task)} already restarted once in this run`;
  }
  if (first.stopped || step.interrupted) return undefined;
  if (step.task === "review" && (moved || done.slice(done.lastIndexOf(first) + 1).some((d) => d.pushed)))
    return undefined;
  return `${nameOf(step.task)} already ran in this run`;
}

/** `step` as the run's next, unless the run's time is up or `repeatLimit` stops it. */
function admit(done: readonly DoneStep[], step: Step, elapsedMs: number, moved = false): Next {
  if (elapsedMs >= RUN_MINUTES * 60_000)
    return { limit: `the run reached its ${String(RUN_MINUTES)} minutes` };
  const repeated = repeatLimit(done, step, moved);
  return repeated ? { limit: repeated } : { step };
}

/**
 * Where a plan's redirect_implement takes the run (Q272): implement on `subject`, told what it
 * stopped and the instruction in `interrupted`. It is implement's one restart.
 */
export const redirectStep = (
  done: readonly DoneStep[],
  subject: SubjectRef,
  interrupted: string,
  elapsedMs: number,
): Next => admit(done, { task: "implement", subject, interrupted }, elapsedMs);

/**
 * Where new input takes a run at a task boundary, or one that listens after it ended (lib/runner.ts):
 * plan, on the subject the input is on, ticket or PR (Q277), with what a plan beside the last task
 * left as its `note`. Input starts plan as it would start a run: its repeat limits count afresh from
 * here, and only the run's time holds it back.
 */
export const inputStep = (
  on: { ref: SubjectRef; kind: "ticket" | "pr" },
  elapsedMs: number,
  note?: string,
): Next => admit([], { task: "plan", subject: on.ref, ...(note ? { note } : {}) }, elapsedMs);

/**
 * The run's next move after its last task in `done` succeeded with `outcome`:
 * - a hand-off goes on in this run;
 * - the PR a task opened, updated or pushed to, as implement, a retro or plan on a PR do, gets a
 *   review;
 * - otherwise a ticket's run reviews its PR when the PR's head `moved` since its last review,
 *   whoever pushed (Q240);
 * - otherwise a ticket's run hands the input left on its PR, `unhandled`, to plan there before it
 *   ends, as the PR's own run waited for it.
 * A next step past the run's time, or one `repeatLimit` stops, is a limit.
 */
export function nextStep(
  run: SubjectRef,
  done: readonly DoneStep[],
  outcome: Outcome,
  { unhandled, moved, elapsedMs }: { unhandled?: SubjectRef; moved?: SubjectRef; elapsedMs: number },
): Next {
  const last = done.at(-1);
  if (!last) throw new Error("nextStep needs the task the run just did.");
  let step: Step | undefined;
  if (outcome.handOff) {
    step = outcome.handOff;
  } else if (outcome.pr) {
    step = { task: "review", subject: outcome.pr };
  } else if (moved) {
    return admit(done, { task: "review", subject: moved }, elapsedMs, true);
  } else if (unhandled && !done.some((d) => d.task === "plan" && sameSubject(d.subject, unhandled))) {
    step = { task: "plan", subject: unhandled };
  }
  if (!step) return { end: true };
  return admit(done, step, elapsedMs);
}

/** Whether a hand-off to `step` goes on in the run: on the run's own subject, or the last task's. */
export const staysInRun = (run: SubjectRef, last: SubjectRef, step: Step): boolean =>
  sameSubject(step.subject, run) || sameSubject(step.subject, last);

/** A run attempt's name, as its replies' tags carry it: a re-run is a run of its own. */
export const attemptName = (run: { id: number | string; attempt: number | string }): string =>
  `${String(run.id)}-${String(run.attempt)}`;

/** A step as a log line names it. */
export const describeStep = (step: Step): string => `${step.task} on ${describeSubject(step.subject)}`;
