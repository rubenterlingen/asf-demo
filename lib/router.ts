// The router: takes one event from a target repo and either starts the right task or ends.
import { isInputEvent, type Event } from "./event.ts";
import type { GitHub, SubjectView } from "./github.ts";
import { unacknowledged } from "./input.ts";
import { handledBefore, hasReplied, PAUSE_TAG } from "./reply.ts";
import { ROUTES } from "./routes.ts";
import { INPUT_PENDING } from "./base.ts";
import { CHAIN_LIMIT, chainRuns } from "./chain.ts";
import { activeRuns, attemptName, type TaskRun } from "./runs.ts";
import { describeSubject, repoPath } from "./subject.ts";
import { isTask, takesInput, TASKS, type TaskName } from "./tasks.ts";

const NEEDS_HUMAN = "needs-human";

export type RouterContext = {
  /** The App's client for the event's target repo. */
  target: GitHub;
  /** A client for ASF's own repo, where the task workflows run. */
  asf: GitHub;
  asfRepo: string;
  /** The ref the router runs from: tasks run from the same one. */
  ref: string;
  appLogin: string;
};

/** Handles one event. Returns what it did, as a line for the run's log. */
export async function route(event: Event, router: RouterContext): Promise<string> {
  const { target } = router;
  const where = describeSubject(event.subject);
  const view = await target.readSubject(event.subject);

  const rejected = await rejection(event, view, target, router.appLogin);
  if (rejected) return rejected;

  const input = isInputEvent(event);
  const fromApp = event.actor === router.appLogin;
  // Human input lifts needs-human: from here on, the subject no longer waits.
  const waitsForHuman = view.labels.includes(NEEDS_HUMAN) && !input;
  if (input && view.labels.includes(NEEDS_HUMAN)) await target.removeLabel(event.subject, NEEDS_HUMAN);

  // The run that sends input-pending is still finishing, so it would count as running.
  const running = event.event === "input-pending" ? [] : await runningTasks(router, event, view);
  // A retry starts the task of the run that failed, as its next try.
  let task: TaskName | undefined =
    event.event === "retry" && event.task && isTask(event.task) ? event.task : undefined;
  if (input) {
    // A review runs beside the input: it goes to a comment response.
    const takers = running.filter((run) => takesInput(run.task));
    const waiting = takers.find((run) => !TASKS[run.task].interruptible);
    if (waiting) {
      await target.addLabel(event.subject, INPUT_PENDING);
      return `Waiting: ${waiting.task} is running on ${where}, so the input waits for it (${INPUT_PENDING}).`;
    }
    task = takers[0]?.task;
  }
  task ??= ROUTES.find((r) => matches(r.when, event, view, input))?.task;
  if (!task) return `Ignored: no route for ${event.event} ${event.action ?? ""} on ${where}.`;

  const runs = await chainRuns(target, event.subject, view, router.appLogin);
  if (runs >= CHAIN_LIMIT) {
    // Paused once: needs-human holds back the App's events until a human writes.
    if (!waitsForHuman) {
      await target.addLabel(event.subject, NEEDS_HUMAN);
      await target.createComment(
        event.subject,
        `I've paused after ${String(runs)} runs without your input. Reply to continue.\n\n${PAUSE_TAG}`,
      );
    }
    return `Stopped: ${task} on ${where} after ${String(runs)} runs without human input.`;
  }

  // A comment response that hands off to a work task finishes its own run.
  if (TASKS[task].group === "work" && !fromApp) {
    for (const run of running.filter((r) => TASKS[r.task].group === "respond")) {
      await router.asf.cancelRun(router.asfRepo, run.id);
    }
  }
  await router.asf.startWorkflow(router.asfRepo, `${task}.yml`, router.ref, {
    repo: repoPath(event.subject.repo),
    number: String(event.subject.number),
    ...(event.try > 1 ? { try: String(event.try) } : {}),
  });
  return `Started ${task} on ${where}${running.some((r) => r.task === task) ? ", in place of its run in progress" : ""}.`;
}

/**
 * Why the factory ignores the event, or undefined when it takes it on. The router and the webhook
 * receiver both ask, so they never disagree.
 */
export async function rejection(
  event: Event,
  view: SubjectView,
  target: GitHub,
  appLogin: string,
): Promise<string | undefined> {
  const where = describeSubject(event.subject);
  if (!view.open) return `Ignored: ${where} is closed.`;
  if (view.fromFork) return `Ignored: ${where} is a PR from a fork.`;
  if (!isFactorySubject(view)) return `Ignored: ${where} isn't a factory ticket or PR.`;

  const fromApp = event.actor === appLogin;
  const input = isInputEvent(event);
  if (input && fromApp) return `Ignored: the App's own ${event.event} on ${where}.`;
  if (!fromApp && !(await target.mayDirect(event.subject.repo, event.actor))) {
    return `Ignored: ${event.actor} doesn't direct the factory on ${repoPath(event.subject.repo)}.`;
  }
  // A human's edit to the App's own comment isn't input: the App's words stay the App's.
  if (input && event.action === "edited" && event.commentId !== null) {
    const inputs =
      event.event === "pull_request_review_comment" ? view.snapshot.reviewComments : view.snapshot.comments;
    if (!inputs.some((i) => i.id === String(event.commentId))) {
      return `Ignored: comment ${String(event.commentId)} on ${where} isn't human input.`;
    }
  }
  if (fromApp && !input && view.labels.includes(NEEDS_HUMAN)) {
    return `Ignored: ${where} waits for a human (${NEEDS_HUMAN}).`;
  }
  return undefined;
}

/**
 * 👀 on what the factory took on: every piece of human input that no reply has handled yet and
 * that has none yet, or the subject for a human's label that starts a task.
 */
export async function acknowledge(
  event: Event,
  view: SubjectView,
  target: GitHub,
  appLogin: string,
): Promise<void> {
  if (isInputEvent(event)) {
    for (const nodeId of unacknowledged(handledBefore(view), view.snapshot)) await target.addEyes(nodeId);
  } else if (
    event.actor !== appLogin &&
    event.action === "labeled" &&
    ROUTES.some((r) => matches(r.when, event, view, false))
  ) {
    await target.addEyes(view.snapshot.subject.nodeId);
  }
}

/** A ticket with an `agent` or `agent:` label, or a PR from an `agent/<n>` branch. */
const isFactorySubject = (view: SubjectView): boolean =>
  view.kind === "ticket"
    ? view.labels.some((label) => label === "agent" || label.startsWith("agent:"))
    : /^agent\/\d+$/.test(view.headRef ?? "");

function matches(
  when: (typeof ROUTES)[number]["when"],
  event: Event,
  view: SubjectView,
  input: boolean,
): boolean {
  return (
    (when.event === undefined || when.event === event.event) &&
    (when.action === undefined || when.action === event.action) &&
    (when.label === undefined || when.label === event.label) &&
    (when.kind === undefined || when.kind === view.kind) &&
    (when.hasLabel === undefined || view.labels.includes(when.hasLabel)) &&
    !when.lacksLabels?.some((label) => view.labels.includes(label)) &&
    (when.input === undefined || input)
  );
}

/**
 * The task runs on the subject that Actions hasn't completed and that haven't finished their work.
 * Runs that can't wait for input come first.
 *
 * A task that isn't interruptible replies once, at the end of its work, so once it has replied its
 * input no longer waits for its job's cleanup. An interruptible one, as comment response, can reply
 * several times, so it counts as running until Actions completes it: restarting it in its cleanup
 * only costs a cancelled cleanup.
 *
 * When Actions can't say what runs, the route fails rather than guess: a guess of nothing running
 * would start a second implement, or a comment response beside one. The failed route shows in the
 * Dispatch workflow's runs, where a re-run routes the event again.
 */
async function runningTasks(router: RouterContext, event: Event, view: SubjectView): Promise<TaskRun[]> {
  const runs = await activeRuns(router.asf, router.asfRepo, event.subject);
  return runs
    .filter((run) => TASKS[run.task].interruptible || !hasReplied(view, attemptName(run)))
    .sort((a, b) => Number(TASKS[a.task].interruptible) - Number(TASKS[b.task].interruptible));
}
