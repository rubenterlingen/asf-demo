// The base around every run: the intro comment, the labels, 👀 and the closing reply. begin() runs
// before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { GitHubError, type GitHub, type SubjectView } from "./github.ts";
import {
  eyesOnSeen,
  finishRun,
  hasNewInput,
  parseMarker,
  renderIntro,
  startRun,
  type Change,
  type Seen,
} from "./marker.ts";
import { repoPath, type Kind, type SubjectRef } from "./subject.ts";
import { workOf } from "./tasks.ts";

export type Run = {
  task: string;
  subject: SubjectRef;
  interruptible: boolean;
  runId: string;
};

export type Result = "success" | "failed" | "cancelled";

/** What begin() hands to the later steps, through a file on the runner. */
export type State = {
  kind: Kind;
  introCommentId: number;
  input: Seen;
  changes: Change[];
};

/** The hidden line the agent ends each reply with, so the cleanup knows the run replied. */
export const replyTag = (runId: string): string => `<!-- asf-reply ${runId} -->`;

export async function readState(stateFile: string): Promise<State | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as State) : undefined;
}

const WORKING = "agent:working";
export const INPUT_PENDING = "agent:input-pending";

/** The intro comment's visible text, the same on every update: only its marker changes. */
const introText = (kind: Kind): string =>
  `🤖 ASF is following this ${kind === "pr" ? "PR" : "ticket"}. It reacts with 👀 while it works on something you wrote, and replies when it's done.`;

export async function begin(run: Run, gh: GitHub, view: SubjectView, stateFile: string): Promise<void> {
  const { marker, input, changes } = startRun(parseMarker(view.intro?.body), view.snapshot, run);
  const body = renderIntro(introText(view.kind), marker);

  // Posted once, the first time ASF joins; after that it stays where it is, wherever that is.
  let introCommentId: number;
  if (view.intro) {
    introCommentId = view.intro.id;
    await gh.updateComment(run.subject.repo, introCommentId, body);
  } else {
    introCommentId = await gh.createComment(run.subject, body);
  }
  const state: State = { kind: view.kind, introCommentId, input, changes };
  await writeFile(stateFile, JSON.stringify(state));

  if (!run.interruptible) await gh.addLabel(run.subject, WORKING);
}

/**
 * Ends the run in the intro comment's marker, read afresh right before the write so a newer run's
 * begin isn't overwritten. Returns who owns the subject now: a newer run handles the same input, so
 * the 👀 stay for it, and it replies.
 */
async function finishMarker(
  run: Run,
  gh: GitHub,
  state: State,
  result: Result | undefined,
  view: SubjectView | undefined,
): Promise<"this run" | "a newer run"> {
  const text = await gh.readComment(run.subject.repo, state.introCommentId).catch((error: unknown) => {
    if (error instanceof GitHubError && error.status === 404) return undefined;
    throw error;
  });
  // A human deleted the intro comment. Only a newer run's begin posts another.
  if (text === undefined) return view?.intro ? "a newer run" : "this run";
  const marker = finishRun(parseMarker(text), {
    runId: run.runId,
    succeeded: result === "success",
    input: state.input,
  });
  if (!marker) return "a newer run";
  await gh.updateComment(run.subject.repo, state.introCommentId, renderIntro(introText(state.kind), marker));
  return "this run";
}

/** The cleanup's reply, for a run that failed or stopped, or ended without one of its own. */
const fallbackReply = (task: string, result: Result | undefined): string =>
  result === "success"
    ? `🤖 ASF finished ${workOf(task)}.`
    : `🤖 ASF couldn't finish ${workOf(task)}. Reply to try again.`;

export type EndOptions = {
  gh: GitHub;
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

  // Without state, begin() never got as far as the intro comment or the labels.
  const state = await readState(options.stateFile);
  if (!state) return errors;

  // Only a task that isn't interruptible set agent:working, and only its input waits for it.
  const pending =
    !run.interruptible &&
    (await attempt(async () => (await gh.labels(run.subject)).includes(INPUT_PENDING), false));

  const view = await attempt(() => gh.readSubject(run.subject));
  // On an error, the run still replies and takes its 👀 off: better twice than never.
  const owner = await attempt(() => finishMarker(run, gh, state, result, view), "this run");
  // New input restarted the run, before or during the agent: the next run handles it all, and replies.
  const restarted =
    result !== "success" && result !== "failed" && view && hasNewInput(state.input, view.snapshot);
  if (owner === "this run" && !restarted) {
    const replied = view?.replies.some((body) => body.includes(replyTag(run.runId)));
    // Without the subject, only a run that failed or stopped is sure to need the cleanup's reply.
    if (result !== "success" || (view && !replied)) {
      await attempt(() => gh.createComment(run.subject, fallbackReply(run.task, result)));
    }
    await attempt(async () => {
      // 👀 means working on it. Read again just before, so input a human changed since keeps its 👀.
      const now = await gh.readSubject(run.subject);
      for (const nodeId of eyesOnSeen(state.input, now.snapshot)) await attempt(() => gh.removeEyes(nodeId));
    });
  }

  if (!run.interruptible) await attempt(() => gh.removeLabel(run.subject, WORKING));
  if (pending) {
    await attempt(async () => {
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
