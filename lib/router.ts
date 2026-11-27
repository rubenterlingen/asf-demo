// The router: takes one event from a target repo and either starts the right task or ends. The
// webhook receiver calls it for GitHub's events, and a run's end step for its own input-pending
// and retry, each in process and under the subject's lock.
import { isInputEvent, type Event } from "./event.ts";
import { issueRef, type Asf, type GitHub } from "./github.ts";
import type { SubjectView, TicketTracker } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";
import { INPUT_PENDING, NEEDS_HUMAN, WORKING } from "./labels.ts";
import { LockTimeout, NO_LOCK, RedisError, withLock, type Hold, type Redis } from "./lock.ts";
import { unhandledThread } from "./input.ts";
import {
  handledBefore,
  hasDone,
  PAUSE_TAG,
  refOf,
  refText,
  sameRef,
  UNCLAIMED,
  workingBody,
  workingComments,
  type CommentRef,
  type WorkingComment,
} from "./reply.ts";
import { ROUTES } from "./routes.ts";
import { CHAIN_LIMIT, chainRuns } from "./chain.ts";
import {
  groupOf,
  isOwnedBy,
  hasRunReplied,
  isStarting,
  named,
  ownerName,
  runsAtWork,
  workingCommentOf,
  type RunAtWork,
  type TaskRun,
} from "./runs.ts";
import { describeSubject, isKey, repoPath, type SubjectRef } from "./subject.ts";
import {
  afterCloseOf,
  isTask,
  ownerOfBranch,
  guarded,
  sandboxMinutes,
  takesInput,
  TASKS,
  workingText,
  type TaskName,
} from "./tasks.ts";

export type RouterContext = {
  /** The App's client for the event's target repo: the git host, and its comments in review threads. */
  target: GitHub;
  /** The target repo's ticket trackers: the router reads a subject from its own, and writes it through it. */
  trackers: Trackers;
  /** asf-demo, with a client that may start, cancel and list its runs. */
  asf: Asf;
  /** The ref of asf-demo that tasks run from. */
  ref: string;
  appLogin: string;
  /** Where the tasks on the sandbox route start (lib/sandbox-route.ts); without it, they can't. */
  sandbox?: SandboxRoute;
};

/** A run the router starts on the sandbox route, with the working comment it hands it. */
export type SandboxStart = {
  task: TaskName;
  subject: SubjectRef;
  try: number;
  workingComment: CommentRef;
  /** The runs of its group it replaces: their agents stop. */
  replaces: TaskRun[];
};

export type SandboxRoute = {
  /**
   * Lists the run as at work, under the subject's lock. Returns its ID, and its launch: the rest of
   * its start, which the router runs once the lock is free, and which ends the run itself if it fails.
   */
  start: (run: SandboxStart, router: RouterContext) => Promise<{ id: number; launch: () => Promise<void> }>;
};

/**
 * What routing an event did, as a line for the log, and whether it started a run: a run's end
 * replies itself when its retry starts nothing.
 */
export type Routed = {
  line: string;
  started: boolean;
  /** Whether the run it started takes the subject's input, so it answers the input pending there. */
  answers?: boolean;
  /** A run on the sandbox route's launch, which routeEvent runs after the subject's lock. */
  launch?: () => Promise<void>;
};

const ended = (line: string): Routed => ({ line, started: false });

/**
 * The factory's comments on a subject: on the subject itself through its ticket tracker, or with
 * `thread`, in that review thread of a PR, through the git host.
 */
export function commentsOn(tracker: TicketTracker, gh: GitHub, subject: SubjectRef) {
  return {
    /** Posts a comment; returns its ID. */
    create: (body: string, thread?: number): Promise<number> =>
      thread === undefined
        ? tracker.comment(subject, body)
        : gh.createComment(issueRef(subject), body, thread),
    /** Replaces a comment's body; false when it's gone. */
    update: (id: number, body: string, thread?: number): Promise<boolean> =>
      thread === undefined
        ? tracker.updateComment(subject, id, body)
        : gh.updateComment(subject.repo, id, body, thread),
    /** Deletes a comment; one that's gone already is fine. */
    delete: (id: number, thread?: number): Promise<void> =>
      thread === undefined ? tracker.deleteComment(subject, id) : gh.deleteComment(subject.repo, id, thread),
  };
}

/** The lock that lets one event at a time route on a subject. */
export const lockKey = (subject: SubjectRef): string => `asf-route-${repoPath(subject.repo)}-${subject.key}`;

/**
 * Runs `work` while holding the subject's lock, so the router and a run's end take turns on it.
 * When Redis fails, `work` runs without the lock, and says so in the log: a rare duplicate beats
 * a lost event. Throws LockTimeout when another holder kept the lock for the whole wait.
 */
export async function underLock<T>(
  redis: Redis,
  subject: SubjectRef,
  work: (hold: Hold) => Promise<T>,
): Promise<T> {
  try {
    return await withLock(redis, lockKey(subject), work);
  } catch (error) {
    if (!(error instanceof RedisError)) throw error;
    console.error(`${describeSubject(subject)} goes on without its lock: ${error.message}`);
    return work(NO_LOCK);
  }
}

/**
 * Routes one event under its subject's lock, so two events for one subject are routed one after
 * the other, and logs a line as it begins, so a route cut short still leaves a trace. Routing
 * that fails is tried again after each of `retryDelaysMs`: it fails only before it started a run,
 * so a new try can't start a second one. The last failure, or a LockTimeout, is thrown, so an
 * event waits for its lock at most once.
 */
export async function routeEvent(
  event: Event,
  router: RouterContext,
  redis: Redis,
  retryDelaysMs: number[],
): Promise<Routed> {
  console.log(`Routing ${event.event} ${event.action ?? ""} on ${describeSubject(event.subject)}…`);
  for (let i = 0; ; i++) {
    let routed: Routed;
    try {
      routed = await underLock(redis, event.subject, (hold) => route(event, router, hold));
    } catch (error) {
      const delay = retryDelaysMs[i];
      if (error instanceof LockTimeout || delay === undefined) throw error;
      console.error(
        `Routing ${event.event} on ${describeSubject(event.subject)} failed, trying again:`,
        error,
      );
      await sleep(delay);
      continue;
    }
    // Outside the lock and the tries: a launch never throws, and the next event needn't wait for it.
    await routed.launch?.();
    return routed;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Handles one event; `hold` is the subject's lock, confirmed before each act that needs it. Input
 * pending with no run at work to send it on is routed after the event, as a run's end would send
 * it, unless the event started a run that answers it.
 */
export async function route(event: Event, router: RouterContext, hold: Hold = NO_LOCK): Promise<Routed> {
  const orphan = { pending: false };
  const routed = await routeOnce(event, router, hold, orphan);
  if (!orphan.pending || routed.answers) return routed;
  const pending: Event = {
    ...event,
    event: "input-pending",
    action: null,
    actor: router.appLogin,
    label: null,
    commentId: null,
    task: null,
    try: 1,
  };
  const sent = await routeOnce(pending, router, hold, orphan);
  const launches = [routed.launch, sent.launch].filter((launch) => launch !== undefined);
  return {
    line: `${routed.line}\n${sent.line}`,
    started: routed.started || sent.started,
    ...(launches.length
      ? {
          launch: async () => {
            for (const launch of launches) await launch();
          },
        }
      : {}),
  };
}

/** Handles one event; sets `orphan.pending` when it took off input-pending that no run would send on. */
async function routeOnce(
  event: Event,
  router: RouterContext,
  hold: Hold,
  orphan: { pending: boolean },
): Promise<Routed> {
  const { target } = router;
  const where = describeSubject(event.subject);
  const tracker = router.trackers.of(event.subject);
  const asRead = await tracker.read(event.subject);
  const comments = commentsOn(tracker, target, event.subject);

  const rejected = await rejection(event, asRead, tracker, router.appLogin);
  if (rejected) return ended(rejected);

  const input = isInputEvent(event);
  const fromApp = event.actor === router.appLogin;
  // Human input, or a human's push, lifts needs-human: from here on, the subject no longer waits.
  const human = input || (isPush(event) && !fromApp);
  const waitsForHuman = asRead.labels.includes(NEEDS_HUMAN) && !human;
  if (human && asRead.labels.includes(NEEDS_HUMAN)) await tracker.removeLabel(event.subject, NEEDS_HUMAN);

  const active = await runsAtWork(router.asf, event.subject, asRead);
  // The run that sends input-pending or a retry is still finishing, so it would count as running.
  const finishing = event.event === "input-pending" || event.event === "retry";
  // agent:working tells people a work task is at work; the router finds that run itself, in the
  // runs at work. A label with no work run among them, by the runs list, a working comment's owner
  // or a starting run's working comment, is stale, as after a run whose end never ran: it comes
  // off, and the event routes without it.
  const stale =
    !finishing && asRead.labels.includes(WORKING) && !active.some((run) => !TASKS[run.task].interruptible);
  if (stale) {
    await tracker.removeLabel(event.subject, WORKING);
    console.log(`Cleared ${WORKING} on ${where}: no work task is at work there.`);
  }
  // Input pending with no run at work, as behind a working comment whose run never started or
  // never ended, has no run's end to send it on: it comes off, and goes on after this event.
  const orphaned = !finishing && asRead.labels.includes(INPUT_PENDING) && active.length === 0;
  if (orphaned) {
    await tracker.removeLabel(event.subject, INPUT_PENDING);
    console.log(`Sending on the input pending on ${where}: no run is at work there.`);
    orphan.pending = true;
  }
  // The subject as the rest of the route sees it.
  const cleared = [...(stale ? [WORKING] : []), ...(orphaned ? [INPUT_PENDING] : [])];
  const view = { ...asRead, labels: asRead.labels.filter((label) => !cleared.includes(label)) };
  const running = finishing ? [] : runningTasks(active, view);
  // A retry starts the task of the run that failed, as its next try. Its run's cleanup has
  // checked the chain guard, and it replies if this start fails, so it starts whatever holds.
  const retry = event.event === "retry" && event.task && isTask(event.task) ? event.task : undefined;
  const at = { view, active, running, hold };
  if (retry) return start(retry, event, router, at);
  let task: TaskName | undefined;
  if (input) {
    // A review runs beside the input: it goes to a comment response.
    const takers = running.filter((run) => takesInput(run.task));
    const waiting = takers.find((run) => !TASKS[run.task].interruptible);
    if (waiting) {
      await tracker.addLabel(event.subject, INPUT_PENDING);
      // The run's working comment says the input waits for it, unless it's gone; the run's end
      // sends the input on.
      const comment = workingComments(view).find((c) => owns(waiting, c));
      if (comment) {
        const body = workingBody(workingText(waiting.task), comment.run, { task: waiting.task, waits: true });
        await comments.update(comment.commentId, body, comment.thread);
      }
      return ended(
        `Waiting: ${waiting.task} is running on ${where}, so the input waits for it (${INPUT_PENDING}).`,
      );
    }
    task = takers[0]?.task;
  }
  task ??= ROUTES.find((r) => matches(r.when, event, view, input, fromApp))?.task;
  if (!task) return ended(`Ignored: no route for ${event.event} ${event.action ?? ""} on ${where}.`);
  // A task that looks back on a closed PR runs once per PR, and only when something went wrong
  // there: the chain guard and needs-human never hold it back.
  const afterClose = afterCloseOf(task);
  if (afterClose) {
    if (hasDone(view, task)) return ended(`Ignored: ${where} has had its ${task}.`);
    if (active.some((run) => run.task === task)) return ended(`Ignored: a ${task} is at work on ${where}.`);
    const gate = await afterClose.gate(target, router.trackers, event.subject);
    if ("ignored" in gate) return ended(`Ignored: ${gate.ignored}`);
    if (!gate.signals.length) return ended(`Ignored: nothing went wrong on ${where}, so it gets no ${task}.`);
    return start(task, event, router, at, ` (${gate.signals.join(", ")})`);
  }
  // A review at work goes on: only a push replaces it. So taking agent:review off and on again
  // restarts only a review that isn't at work, however late the label lands.
  if (task === "review" && !isPush(event) && running.some((r) => r.task === "review")) {
    return ended(`Ignored: a review is already at work on ${where}.`);
  }

  // Pending input is a human's, waiting for its answer since before the runs it waited for: the
  // chain guard holds back only what the factory starts by itself.
  // A task the guard doesn't count, it never holds back.
  const runs = guarded(task)
    ? await chainRuns(target, event.subject, view, router.appLogin, named(active))
    : 0;
  if (runs >= CHAIN_LIMIT && event.event !== "input-pending") {
    // Paused once: needs-human holds back the App's events until a human writes.
    if (!waitsForHuman) {
      await tracker.addLabel(event.subject, NEEDS_HUMAN);
      await tracker.comment(
        event.subject,
        `I've paused after ${String(runs)} runs without your input. ${view.kind === "pr" ? "Reply or push" : "Reply"} to continue.\n\n${PAUSE_TAG}`,
      );
    }
    return ended(`Stopped: ${task} on ${where} after ${String(runs)} runs without human input.`);
  }

  // A comment response that hands off to a work task finishes its own run.
  const handedOff =
    TASKS[task].group === "work" && !fromApp ? running.filter((r) => TASKS[r.task].group === "respond") : [];
  if (handedOff.length && !(await hold.confirm())) return ended(lostLock(event.subject, task));
  const known = new Set(named(active).map((r) => r.id));
  for (const run of handedOff) await cancel(router, run, known);
  return start(task, event, router, at);
}

/**
 * Cancels a run at work. One that is starting is looked for once, by the working comment its
 * run-name names, among the runs Actions doesn't list as `known`; when it isn't there yet, it runs
 * on, and the log says so.
 */
async function cancel(router: RouterContext, run: RunAtWork, known: Set<number>): Promise<void> {
  const { asf } = router;
  if (!isStarting(run)) return asf.gh.cancelRun(asf.repo, run.id);
  // One look, under the subject's lock: the lock waits for it, and it's bounded.
  const id = await findRun(router, `${run.task}.yml`, run.workingComment, run.since, known, [0]);
  if (id !== undefined) return asf.gh.cancelRun(asf.repo, id);
  console.error(
    `The starting ${run.task} run with working comment ${refText(run.workingComment)} wasn't found to cancel: it runs on.`,
  );
}

/**
 * The subject as the router read it, the runs at work on it, those it counts as running, and the
 * lock it reads them under.
 */
type AtWork = { view: SubjectView; active: RunAtWork[]; running: RunAtWork[]; hold: Hold };

/** Whether `run` owns working comment `comment`, or was handed it as it started. */
const owns = (run: RunAtWork, comment: WorkingComment): boolean =>
  sameRef(refOf(comment), run.workingComment) || (!isStarting(run) && isOwnedBy(comment.run, run.id));

/** The line for a route that lost its lock before it acted: it stops there. */
const lostLock = (subject: SubjectRef, task: TaskName): string =>
  `Stopped: the lock on ${describeSubject(subject)} expired before ${task} started.`;

/**
 * Starts `task` on the event's subject, as the event's try, with its working comment; `running`
 * says whether it replaces one, and `why` goes in the line for the log.
 *
 * A run that replaces one in its group, or is the next try of one, takes over that run's working
 * comment, so a person sees one comment that keeps saying the factory is at work; when that
 * comment is gone, or there is none, the run gets a new one. The comment's tag names the run
 * that owns it once Actions has said which.
 */
async function start(
  task: TaskName,
  event: Event,
  router: RouterContext,
  { view, active, running, hold }: AtWork,
  why = "",
): Promise<Routed> {
  const { target, asf } = router;
  const { subject } = event;
  const tracker = router.trackers.of(subject);
  const comments = commentsOn(tracker, target, subject);
  const takesOver = TASKS[task].interruptible || event.event === "retry";
  const before = takesOver ? active.filter((r) => groupOf(r.task) === groupOf(task)) : [];
  // Actions queues a run behind its group's; the sandbox route has no queue, so a run there that
  // takes nothing over starts only when its group has none at work.
  const busy = active.find((r) => groupOf(r.task) === groupOf(task));
  if (sandboxMinutes(task) !== undefined && !takesOver && busy) {
    return ended(
      `Ignored: ${busy.task} is at work on ${describeSubject(subject)}, and ${task} waits in no queue.`,
    );
  }
  const text = workingText(task);
  const thread = threadFor(task, event, view);
  // The comment it takes over, while that is where this run's input is; a retry's stays where it
  // is. Rewriting it checks it's still there, before the run is handed it.
  const taken = workingComments(view)
    .filter((c) => before.some((run) => owns(run, c)))
    .at(-1);
  const kept = taken && (event.event === "retry" || taken.thread === thread) ? taken : undefined;
  const keeps =
    kept && (await comments.update(kept.commentId, workingBody(text, kept.run, { task }), kept.thread));
  const place = kept && keeps ? kept.thread : thread;
  const commentId =
    kept && keeps ? kept.commentId : await comments.create(workingBody(text, UNCLAIMED, { task }), place);
  const ref = { id: commentId, review: place !== undefined };
  const file = `${task}.yml`;
  if (!(await hold.confirm())) {
    if (!keeps) await comments.delete(commentId, place).catch(() => undefined);
    return ended(lostLock(subject, task));
  }
  // A work task's agent:working goes on before its run starts, under the lock, so people see the
  // task at work from the start; the run's end takes it off. Input waits for the run itself, which
  // the router finds by the runs list and the working comments, not by the label.
  const work = !TASKS[task].interruptible;
  const addedWorking = work && !view.labels.includes(WORKING);
  let started: Awaited<ReturnType<typeof asf.gh.startWorkflow>>;
  let launch: (() => Promise<void>) | undefined;
  try {
    if (work) await tracker.addLabel(subject, WORKING);
    if (sandboxMinutes(task) !== undefined) {
      if (!router.sandbox)
        throw new Error(`${task} runs on the sandbox route, which this router can't start.`);
      const replaces = named(before);
      const onSandbox = await router.sandbox.start(
        { task, subject, try: event.try, workingComment: ref, replaces },
        router,
      );
      started = { runId: onSandbox.id, at: new Date().toISOString() };
      launch = onSandbox.launch;
    } else {
      started = await asf.gh.startWorkflow(asf.repo, file, router.ref, {
        repo: repoPath(subject.repo),
        number: subject.key,
        try: String(event.try),
        "working-comment": refText(ref),
      });
    }
  } catch (error) {
    if (!keeps) await comments.delete(commentId, place).catch(() => undefined);
    if (addedWorking) await tracker.removeLabel(subject, WORKING).catch(() => undefined);
    throw error;
  }
  const known = new Set(named(active).map((r) => r.id));
  // These looks run under the subject's lock, so the next event waits for them: their delays
  // bound that to about 8 s.
  const runId = started.runId ?? (await findRun(router, file, ref, started.at, known));
  if (runId === undefined) {
    console.error(
      `The run of ${file} with working comment ${refText(ref)} wasn't found: the comment stays unclaimed.`,
    );
  } else {
    // A failed claim leaves the comment to its earlier owner's end, or to the sweep.
    await comments
      .update(commentId, workingBody(text, ownerName({ id: runId }), { task }), place)
      .catch((error: unknown) => {
        console.error("Claiming the working comment failed:", error);
      });
  }
  // The comment this run didn't take over, in the place its input left, goes: the new one says it.
  if (taken && taken !== kept) {
    await comments.delete(taken.commentId, taken.thread).catch((error: unknown) => {
      console.error("Deleting the working comment this run moved from failed:", error);
    });
  }
  const replaces = running.some((r) => r.task === task) ? ", in place of its run in progress" : "";
  return {
    line: `Started ${task} on ${describeSubject(event.subject)}${replaces}${why}.`,
    started: true,
    answers: takesInput(task),
    ...(launch ? { launch } : {}),
  };
}

/**
 * The review thread a run's working comment goes in, by the thread's first comment, or undefined
 * for the subject itself: the thread that holds all the input the run starts on, when the input
 * starts it and the task takes it.
 */
function threadFor(task: TaskName, event: Event, view: SubjectView): number | undefined {
  const onInput = isInputEvent(event) || event.event === "input-pending" || event.event === "retry";
  return onInput && takesInput(task) ? unhandledThread(handledBefore(view), view.snapshot) : undefined;
}

/** How long to wait before each look for a run GitHub started without saying its ID. */
const FIND_RUN_DELAYS_MS = [0, 500, 1000, 2000, 4000];

/**
 * The run of `file` started at `at` (GitHub's clock) for working comment `comment`, which its run-name carries,
 * when the run's start didn't say its ID: the newest such run other than those already `known`,
 * looked for after each of `delays`.
 * Undefined when it isn't found, also when the listing fails: the run has started either way.
 */
async function findRun(
  router: RouterContext,
  file: string,
  comment: CommentRef,
  at: string,
  known: Set<number>,
  delays = FIND_RUN_DELAYS_MS,
): Promise<number | undefined> {
  // A minute's margin for the two clocks; an older run with the same comment is one already known.
  const since = new Date(Date.parse(at) - 60_000).toISOString();
  for (const delay of delays) {
    await sleep(delay);
    let runs: { id: number; title: string }[];
    try {
      runs = await router.asf.gh.runsSince(router.asf.repo, file, since);
    } catch (error) {
      console.error(`Listing the runs of ${file} failed:`, error);
      return undefined;
    }
    const ids = runs
      .filter((r) => sameRef(workingCommentOf(r.title), comment) && !known.has(r.id))
      .map((r) => r.id);
    if (ids.length) return Math.max(...ids);
  }
  return undefined;
}

const isPush = (event: Event): boolean => event.event === "pull_request" && event.action === "synchronize";

/**
 * Why the factory ignores the event, or undefined when it takes it on.
 */
async function rejection(
  event: Event,
  view: SubjectView,
  tracker: TicketTracker,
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
    if (event.action === "labeled" && !fromApp && !(await tracker.mayDirect(event.subject, event.actor))) {
      return `Ignored: ${event.actor} doesn't direct the factory on ${repoPath(event.subject.repo)}.`;
    }
    return undefined;
  }
  if (!isFactorySubject(view)) return `Ignored: ${where} isn't a factory ticket or PR.`;

  const input = isInputEvent(event);
  if (input && fromApp) return `Ignored: the App's own ${event.event} on ${where}.`;
  if (!fromApp && !(await tracker.mayDirect(event.subject, event.actor))) {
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
  // A retry is held back by nothing: its run's cleanup checked. Nor is a task the chain guard
  // doesn't count.
  const routed = ROUTES.find((r) => matches(r.when, event, view, input, fromApp))?.task;
  if (
    fromApp &&
    !input &&
    event.event !== "retry" &&
    view.labels.includes(NEEDS_HUMAN) &&
    guarded(routed ?? null)
  ) {
    return `Ignored: ${where} waits for a human (${NEEDS_HUMAN}).`;
  }
  return undefined;
}

/** A ticket with an `agent` or `agent:` label, or a PR from an `agent/<key>` branch or a task's own. */
const isFactorySubject = (view: SubjectView): boolean =>
  view.kind === "ticket"
    ? view.labels.some((label) => label === "agent" || label.startsWith("agent:"))
    : isKey(/^agent\/(.+)$/.exec(view.headRef ?? "")?.[1] ?? "") || ownerOfBranch(view.headRef) !== undefined;

/** The task that looks back on the closed PR the event is about, which it starts or retries. */
function afterCloseTask(event: Event, view: SubjectView): TaskName | undefined {
  // The after-close routes ask for no input and no person, so neither flag changes what matches.
  const task =
    event.event === "retry"
      ? event.task
      : ROUTES.find((r) => matches(r.when, event, view, false, false))?.task;
  return task && isTask(task) && afterCloseOf(task) ? task : undefined;
}

function matches(
  when: (typeof ROUTES)[number]["when"],
  event: Event,
  view: SubjectView,
  input: boolean,
  fromApp: boolean,
): boolean {
  return (
    (when.event === undefined || when.event === event.event) &&
    (when.action === undefined || when.action === event.action) &&
    (when.label === undefined || when.label === event.label) &&
    (when.kind === undefined || when.kind === view.kind) &&
    (when.open === undefined || when.open === view.open) &&
    (when.hasLabel === undefined || view.labels.includes(when.hasLabel)) &&
    !when.lacksLabels?.some((label) => view.labels.includes(label)) &&
    (when.input === undefined || input) &&
    (when.human === undefined || !fromApp)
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
function runningTasks(active: RunAtWork[], view: SubjectView): RunAtWork[] {
  return active
    .filter((run) => TASKS[run.task].interruptible || isStarting(run) || !hasRunReplied(view, run))
    .sort((a, b) => Number(TASKS[a.task].interruptible) - Number(TASKS[b.task].interruptible));
}
