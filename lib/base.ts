// The base around every run: the labels, the working comment, 👀 and the closing reply. begin()
// runs before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { GitHub, SubjectView } from "./github.ts";
import { changesSince, eyesOnSeen, hasNewInput, type Change, type Snapshot } from "./input.ts";
import { handledBefore, hasReplied, replyTag, workingComments, workingTag } from "./reply.ts";
import { activeRuns, attemptName, groupOf, isLater } from "./runs.ts";
import { repoPath, type Kind, type SubjectRef } from "./subject.ts";
import { takesInput, TASKS, workingText, workOf } from "./tasks.ts";

export type Run = {
  task: string;
  subject: SubjectRef;
  interruptible: boolean;
  /** The Actions run, and which attempt of it this is: a re-run is a run of its own. */
  runId: number;
  attempt: number;
};

/** The run attempt's name, as its tags carry it. */
export const runName = (run: Run): string => attemptName({ id: run.runId, attempt: run.attempt });

export type Result = "success" | "failed" | "cancelled";

/** What begin() hands to the later steps, through a file on the runner. */
export type State = {
  kind: Kind;
  /** The time the run's replies' tag carries: everything changed before it was in the run's first read. */
  startedAt: string;
  /** The human input the run's first read returned. */
  seen: Snapshot;
  changes: Change[];
  /** The run's working comment, which the cleanup deletes; undefined when posting it failed. */
  workingCommentId?: number;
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

const WORKING = "agent:working";
export const INPUT_PENDING = "agent:input-pending";

/** Starts a run on `view`, the subject as it was read first. */
export async function begin(run: Run, gh: GitHub, view: SubjectView, stateFile: string): Promise<void> {
  const state: State = {
    kind: view.kind,
    startedAt: new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString(),
    seen: view.snapshot,
    changes: changesSince(handledBefore(view), view.snapshot),
  };
  // Says the run started, and on what, until it ends. Without it the run still works.
  const body = `${workingText(run.task)}\n\n${workingTag(runName(run))}`;
  try {
    state.workingCommentId = await gh.createComment(run.subject, body);
  } catch (error) {
    console.error("The working comment failed:", error);
  }
  await writeFile(stateFile, JSON.stringify(state));

  if (!run.interruptible) await gh.addLabel(run.subject, WORKING);
}

/** The cleanup's reply, for a run that failed or stopped, or ended without one of its own. */
const fallbackReply = (task: string, result: Result | undefined): string =>
  result === "success"
    ? `I've finished ${workOf(task)}.`
    : `I couldn't finish ${workOf(task)}. Reply to try again.`;

export type EndOptions = {
  gh: GitHub;
  /** A client for ASF's own repo, where the task workflows run. */
  asf: GitHub;
  asfRepo: string;
  /** Sends the input-pending event to asf-demo. */
  dispatch: (payload: Record<string, unknown>) => Promise<void>;
  appLogin: string;
  stateFile: string;
  /** How run.ts ended; undefined when the job stopped before it finished. */
  result: Result | undefined;
};

/**
 * Wraps up a run, after a success, a failure or a cancellation. Each part runs even when an
 * earlier one fails; the errors are returned, so the caller can fail the step.
 */
export async function end(run: Run, options: EndOptions): Promise<unknown[]> {
  const { gh, result } = options;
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
  const self = { id: run.runId, attempt: run.attempt };
  const name = runName(run);

  const view = await attempt(() => gh.readSubject(run.subject));
  const active = await attempt(() => activeRuns(options.asf, options.asfRepo, run.subject));
  // A later run in the same group that is still at work replaces this one: it handles the same
  // input, so the 👀 stay for it, and it replies. A run in the other group works beside this one.
  // Without the runs, the run still replies and takes its 👀 off: better twice than never.
  const replaced = (active ?? []).some(
    (other) =>
      groupOf(other.task) === groupOf(run.task) &&
      isLater(other, self) &&
      !(view && hasReplied(view, attemptName(other))),
  );
  // New input restarted the run, before or during the agent: the next run handles it all, and
  // replies. Input never restarts a task that doesn't take it, such as review.
  const restarted =
    takesInput(run.task) &&
    result !== "success" &&
    result !== "failed" &&
    view &&
    hasNewInput(state.seen, view.snapshot);

  // The working comment goes whichever way the run ended; the reply, or the next run's, follows.
  const { workingCommentId } = state;
  if (workingCommentId !== undefined) {
    await attempt(() => gh.deleteComment(run.subject.repo, workingCommentId));
  }
  // So do those of runs that are over but never deleted theirs: a cleanup that never ran, or one
  // stopped while its begin posted the comment. A run Actions still has keeps its own.
  if (view && active) {
    const live = new Set(active.map(attemptName));
    for (const leftover of workingComments(view)) {
      if (leftover.run === name || live.has(leftover.run)) continue;
      await attempt(() => gh.deleteComment(run.subject.repo, leftover.commentId));
    }
  }
  // A run that new input stopped, or a newer run replaced, posts nothing: the next run replies.
  if (!replaced && !restarted) {
    const replied = view && hasReplied(view, name);
    // Without the subject, only a run that failed or stopped is sure to need the cleanup's reply.
    // That reply marks the run as failed, so its input stays unhandled for the next run.
    const failed = result !== "success";
    if (failed || (view && !replied)) {
      const body = `${fallbackReply(run.task, result)}\n\n${replyTag(name, state.startedAt, { failed })}`;
      await attempt(() => gh.createComment(run.subject, body));
    }
    await attempt(async () => {
      // 👀 means working on it. Read again just before, so input a human changed since keeps its 👀.
      const now = await gh.readSubject(run.subject);
      for (const nodeId of eyesOnSeen(state.seen, now.snapshot)) await attempt(() => gh.removeEyes(nodeId));
    });
  }

  // Only a task that isn't interruptible sets agent:working, and only its input waits for it.
  if (!run.interruptible) await attempt(() => gh.removeLabel(run.subject, WORKING));
  // Pending input goes on from the end of the run it waits for. An interruptible run sends it on
  // only when it can tell no such run is at work, as when triage hands a PR's input to a comment
  // response. Read last: until the run has replied, the router still counts it as running and adds
  // the label.
  const sendsPending =
    !run.interruptible ||
    (active !== undefined &&
      !active.some((other) => other.id !== self.id && !TASKS[other.task].interruptible));
  if (sendsPending) {
    await attempt(async () => {
      if (!(await gh.labels(run.subject)).includes(INPUT_PENDING)) return;
      await gh.removeLabel(run.subject, INPUT_PENDING);
      // The shape #3's router receives from every source; this event fills only some of it.
      await options.dispatch({
        repo: repoPath(run.subject.repo),
        number: run.subject.number,
        kind: state.kind,
        event: "input-pending",
        action: null,
        actor: options.appLogin,
        label: null,
        comment_id: null,
        review_id: null,
      });
    });
  }

  return errors;
}
