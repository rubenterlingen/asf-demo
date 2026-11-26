// The base around every run: the labels, the working comment, the agent's outbox, the push, the
// closing reply, the retry and pending input. begin() runs before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { CHAIN_LIMIT, chainRuns } from "./chain.ts";
import type { Asf, GitHub } from "./github.ts";
import { INPUT_PENDING, NEEDS_HUMAN, WORKING } from "./labels.ts";
import { renderConversation } from "./conversation.ts";
import { changesSince, hasNewInput, type Change, type Snapshot } from "./input.ts";
import { parseEvent } from "./event.ts";
import { LockTimeout, type Redis } from "./lock.ts";
import { commentsOn, routeEvent, underLock, type RouterContext } from "./router.ts";
import {
  handledBefore,
  hasReplied,
  replyTag,
  isYoungUnclaimed,
  UNCLAIMED,
  workingBody,
  refOf,
  sameRef,
  workingComments,
  type CommentRef,
  type WorkingComment,
  type Mark,
} from "./reply.ts";
import {
  activeRuns,
  attemptName,
  groupOf,
  isLater,
  isOwnedBy,
  hasRunReplied,
  isStarting,
  named,
  ownerName,
  ownerRunId,
  runsAtWork,
  type RunAtWork,
} from "./runs.ts";
import { repoPath, type Kind, type SubjectRef } from "./subject.ts";
import { postOutbox, readOutbox, type TrackerOf } from "./outbox.ts";
import type { SubjectView, TicketTracker } from "./tracker.ts";
import { namingTicket, trackerConfigOf, type Trackers } from "./trackers.ts";
import { readJournal } from "./tools/journal.ts";
import { pushBranch, type Push } from "./workspace.ts";
import {
  afterCloseOf,
  guarded,
  handsOff,
  isTask,
  mustReply,
  mustReview,
  prOf,
  postsOutbox,
  showsConversation,
  replyMark,
  takesInput,
  TASKS,
  tryAgainOf,
  workingText,
  workOf,
} from "./tasks.ts";

export type Run = {
  task: string;
  subject: SubjectRef;
  interruptible: boolean;
  /** The Actions run, and which attempt of it this is: a re-run is a run of its own. */
  runId: number;
  attempt: number;
  /** Which try of the task this run is: 1, or more when the cleanup of a failed run started it. */
  try: number;
  /** The working comment the router posted or handed over for this run; none for a run started by hand. */
  workingComment?: CommentRef;
};

/** The run attempt's name, as its tags carry it. */
export const runName = (run: Run): string => attemptName({ id: run.runId, attempt: run.attempt });

/** How run.ts ended: `timeout` when the agent ran out of its time, `cancelled` when the job was. */
export type Result = "success" | "failed" | "timeout" | "cancelled";

/** What begin() hands to the later steps, through a file on the runner. */
export type State = {
  kind: Kind;
  /** The run's branch, the only one its end pushes. */
  branch: string;
  /** The time the run's replies' tag carries: everything changed before it was in the run's first read. */
  startedAt: string;
  /** The human input the run's first read returned. */
  seen: Snapshot;
  changes: Change[];
  /** The run's working comment, which its end deletes while the run owns it; undefined when there is none. */
  workingCommentId?: number;
  /** The review thread the working comment is in, by the thread's first comment; none on the subject. */
  workingCommentThread?: number;
  /** For a task that hands off: the other tasks at work on the subject; undefined when Actions couldn't say. */
  running?: string[];
  /** The conversation as the run's first read returned it, for the prompt; for the tasks that show it. */
  conversation?: string;
  /** The prompt arguments of the task's own preparation (lib/prepare.ts). */
  promptArgs?: Record<string, string>;
};

/**
 * How far before its first read a run counts as started. GitHub can answer a read without a
 * comment saved a moment before it, so input from just before the read isn't counted as handled.
 * Runs start at least ten seconds after the input that starts them, so that stays handled.
 */
const READ_MARGIN_MS = 5000;

export async function readState(stateFile: string): Promise<State | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as State) : undefined;
}

export async function writeState(stateFile: string, state: State): Promise<void> {
  await writeFile(stateFile, JSON.stringify(state));
}

/** Starts a run on `view`, the subject as `tracker` read it first. */
export async function begin(
  run: Run,
  tracker: TicketTracker,
  view: SubjectView,
  stateFile: string,
  asf: Asf,
  branch: string,
): Promise<void> {
  const state: State = {
    kind: view.kind,
    branch,
    startedAt: new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString(),
    seen: view.snapshot,
    changes: changesSince(handledBefore(view), view.snapshot),
  };
  if (showsConversation(run.task))
    state.conversation = renderConversation(view.conversation, view.kind, run.subject.key);
  if (handsOff(run.task)) {
    try {
      const others = (await runsAtWork(asf, run.subject, view)).filter((r) => !isSelf(r, run));
      state.running = [...new Set(others.map((r) => r.task))];
    } catch (error) {
      console.error("The runs at work beside this one are unknown:", error);
    }
  }
  // The router posted the working comment as it started the run, and the subject as first read
  // shows it. A run started by hand posts its own, and so does a re-run by hand whose first
  // attempt's end deleted the one it was handed; without one the run still works.
  const handed = workingComments(view).find((c) => sameRef(refOf(c), run.workingComment));
  state.workingCommentId = handed?.commentId;
  if (handed?.thread !== undefined) state.workingCommentThread = handed.thread;
  if (state.workingCommentId === undefined) {
    try {
      state.workingCommentId = await tracker.comment(
        run.subject,
        workingBody(workingText(run.task), ownerName({ id: run.runId }), { task: run.task }),
      );
    } catch (error) {
      console.error("The working comment failed:", error);
    }
  }
  await writeState(stateFile, state);
}

/** The cleanup's reply, for a run that failed or stopped, or ended without one of its own. */
function fallbackReply(run: Run, result: Result | undefined): string {
  if (result === "success") return `I've finished ${workOf(run.task)}.`;
  const tries = run.try > 1 ? ` after ${String(run.try)} tries` : "";
  return `I couldn't finish ${workOf(run.task)}${tries}. ${tryAgainOf(run.task)}`;
}

/** How long the end waits before each new try of routing that failed: about 30 s in all. */
export const ROUTE_RETRY_DELAYS_MS = [5_000, 10_000, 15_000];

export type EndOptions = {
  /** The git host: the push, the PR, a review thread's comments. */
  gh: GitHub;
  /** The target repo's ticket trackers: the subject's comments and labels are in its own. */
  trackers: Trackers;
  /** The factory's own ticket tracker, which a retro's factory tickets go in. */
  factory: () => Promise<TrackerOf>;
  asf: Asf;
  /** Where the run's end routes its own input-pending and retry, in process, as the receiver does. */
  router: RouterContext;
  /** Where the subject's lock is, which the end takes for its working comment and its routing. */
  redis: Redis;
  /** How long to wait before each new try of routing that failed; ROUTE_RETRY_DELAYS_MS by default. */
  routeRetryDelaysMs?: number[];
  appLogin: string;
  stateFile: string;
  /** How run.ts ended; undefined when the job stopped before it finished. */
  result: Result | undefined;
  /** The agent's checkout, and how to push from it with the App's full token. */
  workspace: Omit<Push, "subject" | "branch">;
  /**
   * The run's ASF tool server's journal of writes (lib/tools/), and the file it writes when it
   * refused a write for a secret: the run has failed then, and none of its outbox is posted.
   */
  tools: { journal: string; failed: string };
};

/**
 * The run's PR as its ticket's tracker shows it: `#9` on GitHub, which links it there; on Jira,
 * where `#9` is plain text, a link to the PR.
 */
function prReference(run: Run, options: EndOptions, number: number): string {
  if (trackerConfigOf(run.subject).kind !== "jira") return `#${String(number)}`;
  const path = `${repoPath(run.subject.repo)}#${String(number)}`;
  return `[${path}](${options.workspace.serverUrl}/${repoPath(run.subject.repo)}/pull/${String(number)})`;
}

/**
 * Delivers a successful run's work, which the agent committed but can't push: pushes the run's
 * branch when it has new commits, then, for a task with a PR, opens it from `.asf/pr.md` or
 * edits the open one's body, and with the task's reply says which.
 */
async function deliver(
  run: Run,
  state: State,
  options: EndOptions,
  file: { title: string; body: string } | undefined,
): Promise<void> {
  const { gh } = options;
  const { repo } = run.subject;
  const pushed = await pushBranch({ ...options.workspace, subject: run.subject, branch: state.branch });
  const pr = prOf(run.task);
  if (!pushed || !pr) return;
  const open = (await gh.pullsFrom(repo, state.branch)).find((p) => p.open);
  let reply: string;
  if (open) {
    if (file) await gh.editPullBody({ repo, number: open.number }, file.body);
    reply = `I updated ${prReference(run, options, open.number)}.`;
  } else {
    if (!file) throw new Error(`${run.task} pushed ${state.branch}, but left no .asf/pr.md for its PR.`);
    const head = state.branch;
    // A ticket's PR names it as its tracker links them: a Jira ticket's key starts the title.
    const pull = state.kind === "ticket" ? namingTicket(file, run.subject) : file;
    const number = await gh.openPull(repo, { ...pull, head, base: await gh.defaultBranch(repo) });
    for (const label of ["agent", "agent:review"]) await gh.addLabel({ repo, number }, label);
    reply = `I opened ${prReference(run, options, number)}.`;
  }
  if (pr.reply) {
    await options.trackers
      .of(run.subject)
      .comment(run.subject, `${reply}\n\n${runTag(run, state, replyMark(run.task))}`);
  }
}

/**
 * Wraps up a run, after a success, a failure or a cancellation. Each part runs even when an
 * earlier one fails; the errors are returned, so the caller can fail the step.
 */
export async function end(run: Run, options: EndOptions): Promise<unknown[]> {
  const { gh, trackers } = options;
  const tracker = trackers.of(run.subject);
  const ticket = run.subject;
  let { result } = options;
  const errors: unknown[] = [];
  /** Runs one part of the wrap-up; on an error, records it and returns `fallback`. */
  const attempt = async <T>(work: () => Promise<T>, fallback?: T): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      errors.push(error);
      return fallback;
    }
  };

  // Without state, begin() never got as far as the labels. A working comment it posted is left to
  // the next run's sweep below.
  const state = await readState(options.stateFile);
  if (!state) return errors;
  const refused = existsSync(options.tools.failed)
    ? (await readFile(options.tools.failed, "utf8")).trim()
    : undefined;
  if (refused) {
    console.error(`The run failed: ${refused}`);
    result = "failed";
  }
  // The agent's outbox first, whatever the run's result, as though the agent had posted it as it
  // worked: its reply stands, also when the run failed after. Then the push, and the PR, so the
  // reply that names the PR is the run's own. Work that doesn't arrive fails the run, as does a
  // run that signalled completion without the reply its task must write: none of its outbox is
  // posted, and it tries again, so the cleanup's "I've finished …" never hides it.
  const posted = await attempt(async () => {
    if (refused) throw new Error("A write held a secret: none of the outbox is posted.");
    const outbox = postsOutbox(run.task)
      ? await readOutbox(options.workspace.checkout)
      : { tickets: [], replies: [], labels: [] };
    const replied =
      outbox.replies.length > 0 || readJournal(options.tools.journal).some((done) => done.tool === "reply");
    if (result === "success" && mustReply(run.task) && !replied) {
      throw new Error(`${run.task} wrote no reply, which its prompt asks for.`);
    }
    // A PR whose code review left no result is work nobody checked: the review task finds it later.
    if (result === "success" && mustReview(run.task) && outbox.pr && !outbox.review) {
      throw new Error(`${run.task} wrote no code review in .asf/review.md, which its prompt asks for.`);
    }
    if (outbox.review) console.log(`The code review before the PR:\n${outbox.review}`);
    return postOutbox(outbox, {
      trackers,
      gh,
      subject: run.subject,
      factory: options.factory,
    });
  }, undefined);
  if (!posted && result === "success") result = "failed";
  if (result === "success") {
    const delivered = await attempt(async () => {
      await deliver(run, state, options, posted?.pr);
      return true;
    }, false);
    if (!delivered) result = "failed";
  }
  const self = { id: run.runId, attempt: run.attempt };
  const name = runName(run);
  /** The router's event for this subject, as every source sends it. */
  const event = (fields: Record<string, unknown>) => ({
    repo: repoPath(run.subject.repo),
    number: run.subject.key,
    kind: state.kind,
    action: null,
    actor: options.appLogin,
    label: null,
    comment_id: null,
    review_id: null,
    ...fields,
  });

  /** The runs at work, as the router sees them when there is a `view` of the subject. */
  const readRuns = (view?: SubjectView): Promise<RunAtWork[]> =>
    view ? runsAtWork(options.asf, run.subject, view) : activeRuns(options.asf, run.subject);
  const { workingCommentId, workingCommentThread } = state;
  const ownRef =
    workingCommentId === undefined
      ? undefined
      : { id: workingCommentId, review: workingCommentThread !== undefined };

  /** Deletes a working comment: one in a review thread is the git host's. */
  const deleteWorking = (id: number, thread: number | undefined) =>
    commentsOn(tracker, gh, ticket).delete(id, thread);

  /**
   * Under the subject's lock, so the router can't hand a working comment to a new run between the
   * read and the deletion. A lock that stays taken, the end does without.
   */
  const locked = <T>(work: () => Promise<T>): Promise<T> =>
    underLock(options.redis, run.subject, work).catch((error: unknown) => {
      if (!(error instanceof LockTimeout)) throw error;
      console.error(`${String(error)}: the end goes on without the lock.`);
      return work();
    });

  /**
   * Reads the subject and its runs, and deletes the working comments that are over: the run's
   * own, unless `decide` says it hands it over (`keeps`), and those whose owner run has ended.
   * A work run's end takes agent:working off here too, unless `decide` says its retry takes over
   * (`keepsWorking`), or another work run is at work on the subject, or Actions can't say: the
   * router takes off a label no work run is behind. Returns what it read, and what `decide`
   * decided from it.
   */
  const readAndClearWorkingComments = async <T extends { keeps: boolean; keepsWorking: boolean }>(
    decide: (view?: SubjectView, active?: RunAtWork[]) => Promise<T>,
  ) => {
    const view = await attempt(() => tracker.read(ticket));
    const active = await attempt(() => readRuns(view));
    const decided = await decide(view, active);
    const { keeps } = decided;
    const otherWork = active?.some((other) => !isSelf(other, run) && !TASKS[other.task].interruptible);
    if (!run.interruptible && !decided.keepsWorking && otherWork === false) {
      await attempt(() => tracker.removeLabel(ticket, WORKING));
    }
    const comments = view ? workingComments(view) : [];
    // The run deletes its own while it owns it, also unclaimed; without the subject it deletes it
    // all the same: a gap beats a comment left behind.
    const own = comments.find((c) => sameRef(refOf(c), ownRef));
    const owned = !view || (own !== undefined && (isOwnedBy(own.run, run.runId) || own.run === UNCLAIMED));
    if (workingCommentId !== undefined && owned && !keeps) {
      await attempt(() => deleteWorking(workingCommentId, workingCommentThread));
    }
    if (view && active) {
      for (const leftover of comments) {
        if (!sameRef(refOf(leftover), ownRef) && isOver(leftover, view, active)) {
          await attempt(() => deleteWorking(leftover.commentId, leftover.thread));
        }
      }
    }
    return { ...decided, view, active };
  };

  /**
   * Whether a working comment other than the run's own is over: its owner run has ended, or is
   * this run in an earlier attempt, re-run by hand. One no run has claimed is over once it is no
   * longer young and no run at work was handed it.
   */
  const isOver = (comment: WorkingComment, view: SubjectView, active: RunAtWork[]): boolean => {
    const owner = ownerRunId(comment.run);
    if (owner === undefined) {
      return (
        !isYoungUnclaimed(comment, view.readAt) &&
        !active.some((other) => sameRef(other.workingComment, refOf(comment)))
      );
    }
    return owner === run.runId || !named(active).some((other) => other.id === owner);
  };

  // A later run in the same group that is still at work replaces this one: it handles the same
  // input, and it replies. A run in the other group works beside this one. Without the runs, the
  // run still replies: better twice than never. A run that new input stopped, a newer run
  // replaced, or one that tries again has handed its working comment over.
  const { view, active, replaced, restarted, replied, retries, nextTry } = await locked(() =>
    readAndClearWorkingComments(async (view, active) => {
      // A run in the group that is still starting is later than this one.
      const replaced = (active ?? []).some(
        (other) =>
          groupOf(other.task) === groupOf(run.task) &&
          !isSelf(other, run) &&
          (isStarting(other) || (isLater(other, self) && !(view && hasRunReplied(view, other)))),
      );
      // New input restarted the run, before or during the agent: the next run handles it all,
      // and replies. Input never restarts a task that doesn't take it, such as review.
      const restarted =
        takesInput(run.task) &&
        result !== "success" &&
        result !== "failed" &&
        result !== "timeout" &&
        view !== undefined &&
        hasNewInput(state.seen, view.snapshot);
      // A run whose agent replied has said its piece, also when it failed after: that reply
      // stands, with no fallback from the cleanup and no retry, and it handled the input.
      const replied = view !== undefined && hasReplied(view, name);
      // A run that failed or ran out of time before its agent replied tries again while the chain
      // guard allows: each try counts as a run. It posts nothing, and its next try takes over its
      // working comment. Input that came in meanwhile starts the count of tries afresh, as a
      // human was there. A task that looks back on a closed PR, or one the guard doesn't count,
      // tries by its own count: needs-human and the chain count never hold it back.
      const others = named(active ?? []).filter((other) => !isSelf(other, run));
      const chainAllows = async (subject: SubjectView) =>
        afterCloseOf(run.task) || !guarded(run.task)
          ? run.try < CHAIN_LIMIT
          : !subject.labels.includes(NEEDS_HUMAN) &&
            ((await attempt(() => chainRuns(gh, run.subject, subject, options.appLogin, others))) ??
              CHAIN_LIMIT) +
              run.try <
              CHAIN_LIMIT;
      const retries =
        !replaced &&
        !replied &&
        view !== undefined &&
        isTask(run.task) &&
        (result === "failed" || result === "timeout") &&
        (await chainAllows(view));
      const nextTry = view && hasNewInput(state.seen, view.snapshot) ? 1 : run.try + 1;
      const keeps = replaced || restarted || retries;
      return { keeps, keepsWorking: retries, replaced, restarted, replied, retries, nextTry };
    }),
  );

  /** The cleanup's reply, when the run has none: the run is over. */
  const wrapUp = async () => {
    // Without the subject, only a run that failed or stopped is sure to need the cleanup's reply.
    // That reply marks the run as failed, so its input stays unhandled for the next run.
    const failed = result !== "success";
    if (!replied && (failed || view)) {
      const tag = runTag(run, state, failed ? "failed" : replyMark(run.task));
      await attempt(() => tracker.comment(ticket, `${fallbackReply(run, result)}\n\n${tag}`));
    }
  };
  // A run that new input stopped, or a newer run replaced, posts nothing: the next run replies.
  if (!replaced && !restarted && !retries) await wrapUp();

  // Pending input goes on from the end of the run it waits for, or from triage's hand-off; a run
  // that tries again leaves it to its next try. Triage leaves it to a run that isn't interruptible
  // and still at work; when Actions can't say, it reads again, then routes the input anyway, as
  // the router waits for that run if there is one. Read last: until the run has replied, the
  // router still counts it as running and adds the label.
  let sends = !run.interruptible;
  if (handsOff(run.task)) {
    let runs = active;
    if (!runs) {
      try {
        runs = await readRuns();
      } catch (error) {
        errors.push(error);
      }
    }
    sends = !runs?.some((other) => !isSelf(other, run) && !TASKS[other.task].interruptible);
  }
  /**
   * Whether routing the event started a run, or undefined when it failed after its tries, which
   * is recorded. Its line goes in the job's log.
   */
  const send = (fields: Record<string, unknown>) =>
    attempt(async () => {
      const delays = options.routeRetryDelaysMs ?? ROUTE_RETRY_DELAYS_MS;
      const { line, started } = await routeEvent(
        parseEvent(JSON.stringify(event(fields))),
        options.router,
        options.redis,
        delays,
      );
      console.log(line);
      return started;
    });
  // Removing the label is the claim, so two runs that end at once rarely both send the event; when
  // they do, the second comment response replaces the first in its concurrency group. A route
  // that still fails after its tries puts the label back and fails the step: the input waits for
  // the next run's end to send it on.
  const forwardPending = async () => {
    if (!sends || !(await attempt(() => tracker.removeLabel(ticket, INPUT_PENDING)))) return;
    if ((await send({ event: "input-pending" })) === undefined) {
      await attempt(() => tracker.addLabel(ticket, INPUT_PENDING));
    }
  };

  // The retry goes last, so the next try's start can't cancel this cleanup before it's done. One
  // that starts no run ends the run as its last try would: no working comment, the fallback,
  // input sent on.
  if (!retries) {
    await forwardPending();
  } else if (!(await send({ event: "retry", task: run.task, try: nextTry }))) {
    // Read again under the lock: the comment, and agent:working, are still the run's to take off
    // only if no new run took them over meanwhile.
    await locked(() =>
      readAndClearWorkingComments(() => Promise.resolve({ keeps: false, keepsWorking: false })),
    );
    await wrapUp();
    await forwardPending();
  }

  return errors;
}

/** The tag that ends each of a run's replies. */
export const runTag = (run: Run, state: State, mark: Mark | null): string =>
  replyTag({ run: runName(run), startedAt: state.startedAt, mark, task: run.task, tries: run.try });

/**
 * Whether `other` is this run: by its ID, or, while Actions hasn't named it to the router, by the
 * working comment the router handed it, which it hasn't claimed yet.
 */
const isSelf = (other: RunAtWork, run: Run): boolean =>
  isStarting(other) ? sameRef(other.workingComment, run.workingComment) : other.id === run.runId;
