// The router: takes one event from a target repo and either starts the right task or ends. The
// webhook receiver calls it for GitHub's events, and a run's end step for its own input-pending
// and retry, each in process and under the subject's lock.
import { isInputEvent, type Event } from "./event.ts";
import type { Asf, GitHub, SubjectView } from "./github.ts";
import { INPUT_PENDING, NEEDS_HUMAN } from "./labels.ts";
import { withLock, type LockOptions, type Redis } from "./lock.ts";
import { hasDone, hasReplied, PAUSE_TAG, UNCLAIMED, workingBody, workingComments } from "./reply.ts";
import { ROUTES } from "./routes.ts";
import { CHAIN_LIMIT, chainRuns } from "./chain.ts";
import { activeRuns, attemptName, type TaskRun } from "./runs.ts";
import { describeSubject, repoPath, type SubjectRef } from "./subject.ts";
import {
  afterCloseOf,
  isTask,
  ownerOfBranch,
  takesInput,
  TASKS,
  WAITS_LINE,
  workingText,
  type TaskName,
} from "./tasks.ts";

export type RouterContext = {
  /** The App's client for the event's target repo. */
  target: GitHub;
  /** asf-demo, with a client that may start, cancel and list its runs. */
  asf: Asf;
  /** The ref of asf-demo that tasks run from. */
  ref: string;
  appLogin: string;
};

/** What routing an event did, as a line for the log, and whether it started a run. */
export type Routed = { line: string; started: boolean };

const ended = (line: string): Routed => ({ line, started: false });

/** The lock that lets one event at a time route on a subject. */
export const lockKey = (subject: SubjectRef): string =>
  `asf-route-${repoPath(subject.repo)}-${String(subject.number)}`;

/**
 * Routes one event while holding its subject's lock, so two events for one subject are routed one
 * after the other. Throws LockTimeout when the lock stayed taken.
 */
export function routeLocked(
  event: Event,
  router: RouterContext,
  redis: Redis,
  lock?: LockOptions,
): Promise<Routed> {
  return withLock(redis, lockKey(event.subject), () => route(event, router), lock);
}

/** Handles one event. */
export async function route(event: Event, router: RouterContext): Promise<Routed> {
  const { target } = router;
  const where = describeSubject(event.subject);
  const view = await target.readSubject(event.subject);

  const rejected = await rejection(event, view, target, router.appLogin);
  if (rejected) return ended(rejected);

  const input = isInputEvent(event);
  const fromApp = event.actor === router.appLogin;
  // Human input, or a human's push, lifts needs-human: from here on, the subject no longer waits.
  const human = input || (isPush(event) && !fromApp);
  const waitsForHuman = view.labels.includes(NEEDS_HUMAN) && !human;
  if (human && view.labels.includes(NEEDS_HUMAN)) await target.removeLabel(event.subject, NEEDS_HUMAN);

  const active = await activeRuns(router.asf, event.subject);
  // The run that sends input-pending or a retry is still finishing, so it would count as running.
  const finishing = event.event === "input-pending" || event.event === "retry";
  const running = finishing ? [] : runningTasks(active, view);
  // A retry starts the task of the run that failed, as its next try. Its run's cleanup has
  // checked the chain guard, and it replies if this start fails, so it starts whatever holds.
  const retry = event.event === "retry" && event.task && isTask(event.task) ? event.task : undefined;
  if (retry) return start(retry, event, router, view, active, running);
  let task: TaskName | undefined;
  if (input) {
    // A review runs beside the input: it goes to a comment response.
    const takers = running.filter((run) => takesInput(run.task));
    const waiting = takers.find((run) => !TASKS[run.task].interruptible);
    if (waiting) {
      await target.addLabel(event.subject, INPUT_PENDING);
      // The run's working comment says the input waits for it; the run's end sends it on.
      const comment = workingComments(view).find((c) => c.run === attemptName(waiting));
      if (comment) {
        const body = workingBody(`${workingText(waiting.task)} ${WAITS_LINE}`, comment.run);
        await target.updateComment(event.subject.repo, comment.commentId, body);
      }
      return ended(
        `Waiting: ${waiting.task} is running on ${where}, so the input waits for it (${INPUT_PENDING}).`,
      );
    }
    task = takers[0]?.task;
  }
  task ??= ROUTES.find((r) => matches(r.when, event, view, input))?.task;
  if (!task) return ended(`Ignored: no route for ${event.event} ${event.action ?? ""} on ${where}.`);
  // A task that looks back on a closed PR runs once per PR, and only when something went wrong
  // there: the chain guard and needs-human never hold it back.
  const afterClose = afterCloseOf(task);
  if (afterClose) {
    if (hasDone(view, task)) return ended(`Ignored: ${where} has had its ${task}.`);
    if (active.some((run) => run.task === task)) return ended(`Ignored: a ${task} is at work on ${where}.`);
    const signals = await afterClose.gate(target, event.subject);
    if (!signals.length) return ended(`Ignored: nothing went wrong on ${where}, so it gets no ${task}.`);
    return start(task, event, router, view, active, running, ` (${signals.join(", ")})`);
  }
  // A review at work goes on: only a push replaces it. So taking agent:review off and on again
  // restarts only a review that isn't at work, however late the label lands.
  if (task === "review" && !isPush(event) && running.some((r) => r.task === "review")) {
    return ended(`Ignored: a review is already at work on ${where}.`);
  }

  // Pending input is a human's, waiting for its answer since before the runs it waited for: the
  // chain guard holds back only what the factory starts by itself.
  const runs = await chainRuns(target, event.subject, view, router.appLogin, active);
  if (runs >= CHAIN_LIMIT && event.event !== "input-pending") {
    // Paused once: needs-human holds back the App's events until a human writes.
    if (!waitsForHuman) {
      await target.addLabel(event.subject, NEEDS_HUMAN);
      await target.createComment(
        event.subject,
        `I've paused after ${String(runs)} runs without your input. ${view.kind === "pr" ? "Reply or push" : "Reply"} to continue.\n\n${PAUSE_TAG}`,
      );
    }
    return ended(`Stopped: ${task} on ${where} after ${String(runs)} runs without human input.`);
  }

  // A comment response that hands off to a work task finishes its own run.
  if (TASKS[task].group === "work" && !fromApp) {
    for (const run of running.filter((r) => TASKS[r.task].group === "respond")) {
      await router.asf.gh.cancelRun(router.asf.repo, run.id);
    }
  }
  return start(task, event, router, view, active, running);
}

/**
 * Starts `task` on the event's subject, as the event's try, with its working comment; `running`
 * says whether it replaces one, and `why` goes in the line for the log.
 *
 * A run that replaces one in its group, or is the next try of one, takes over that run's working
 * comment, so a person sees one comment that keeps saying the factory is at work. Otherwise the
 * run gets a new one. The comment's tag names the run that owns it once Actions has said which.
 */
async function start(
  task: TaskName,
  event: Event,
  router: RouterContext,
  view: SubjectView,
  active: TaskRun[],
  running: TaskRun[],
  why = "",
): Promise<Routed> {
  const { target, asf } = router;
  const { subject } = event;
  const takesOver = TASKS[task].interruptible || event.event === "retry";
  const before = new Set(
    takesOver ? active.filter((r) => TASKS[r.task].group === TASKS[task].group).map(attemptName) : [],
  );
  const kept = workingComments(view)
    .filter((c) => before.has(c.run))
    .at(-1);
  const text = workingText(task);
  const commentId = kept?.commentId ?? (await target.createComment(subject, workingBody(text, UNCLAIMED)));
  let runId: number | undefined;
  try {
    runId = await asf.gh.startWorkflow(asf.repo, `${task}.yml`, router.ref, {
      repo: repoPath(subject.repo),
      number: String(subject.number),
      try: String(event.try),
      "working-comment": String(commentId),
    });
  } catch (error) {
    if (!kept) await target.deleteComment(subject.repo, commentId).catch(() => undefined);
    throw error;
  }
  if (runId !== undefined) {
    // A failed claim leaves the comment to its earlier owner's end, or to the sweep.
    const owner = attemptName({ id: runId, attempt: 1 });
    await target.updateComment(subject.repo, commentId, workingBody(text, owner)).catch((error: unknown) => {
      console.error("Claiming the working comment failed:", error);
    });
  }
  const replaces = running.some((r) => r.task === task) ? ", in place of its run in progress" : "";
  return { line: `Started ${task} on ${describeSubject(event.subject)}${replaces}${why}.`, started: true };
}

const isPush = (event: Event): boolean => event.event === "pull_request" && event.action === "synchronize";

/**
 * Why the factory ignores the event, or undefined when it takes it on.
 */
async function rejection(
  event: Event,
  view: SubjectView,
  target: GitHub,
  appLogin: string,
): Promise<string | undefined> {
  const where = describeSubject(event.subject);
  const afterClose = afterCloseTask(event, view);
  if (!view.open && !afterClose) return `Ignored: ${where} is closed.`;
  if (view.fromFork) return `Ignored: ${where} is a PR from a fork.`;
  const fromApp = event.actor === appLogin;
  // Any closed PR, factory PR or not, whoever closed it; the task's label is a director's.
  if (afterClose) {
    if (ownerOfBranch(view.headRef) === afterClose) {
      return `Ignored: ${where} is ${afterClose}'s own PR, which gets no ${afterClose}.`;
    }
    if (
      event.action === "labeled" &&
      !fromApp &&
      !(await target.mayDirect(event.subject.repo, event.actor))
    ) {
      return `Ignored: ${event.actor} doesn't direct the factory on ${repoPath(event.subject.repo)}.`;
    }
    return undefined;
  }
  if (!isFactorySubject(view)) return `Ignored: ${where} isn't a factory ticket or PR.`;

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
  // A retry is held back by nothing: its run's cleanup checked.
  if (fromApp && !input && event.event !== "retry" && view.labels.includes(NEEDS_HUMAN)) {
    return `Ignored: ${where} waits for a human (${NEEDS_HUMAN}).`;
  }
  return undefined;
}

/** A ticket with an `agent` or `agent:` label, or a PR from an `agent/<n>` branch or a task's own. */
const isFactorySubject = (view: SubjectView): boolean =>
  view.kind === "ticket"
    ? view.labels.some((label) => label === "agent" || label.startsWith("agent:"))
    : /^agent\/\d+$/.test(view.headRef ?? "") || ownerOfBranch(view.headRef) !== undefined;

/** The task that looks back on the closed PR the event is about, which it starts or retries. */
function afterCloseTask(event: Event, view: SubjectView): TaskName | undefined {
  const task =
    event.event === "retry" ? event.task : ROUTES.find((r) => matches(r.when, event, view, false))?.task;
  return task && isTask(task) && afterCloseOf(task) ? task : undefined;
}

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
    (when.open === undefined || when.open === view.open) &&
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
 * would start a second implement, or a comment response beside one. The failure is in the log.
 */
function runningTasks(active: TaskRun[], view: SubjectView): TaskRun[] {
  return active
    .filter((run) => TASKS[run.task].interruptible || !hasReplied(view, attemptName(run)))
    .sort((a, b) => Number(TASKS[a.task].interruptible) - Number(TASKS[b.task].interruptible));
}
