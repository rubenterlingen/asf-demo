// The base around every run: the intro comment, the labels, 👀 and the closing reply. begin() runs
// before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { GitHub, SubjectView } from "./github.ts";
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
  /** The App's replies when the run began: one that isn't among them is the run's own. */
  appPosts: string[];
};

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
  const state: State = { kind: view.kind, introCommentId, input, changes, appPosts: view.appPosts };
  await writeFile(stateFile, JSON.stringify(state));

  if (!run.interruptible) await gh.addLabel(run.subject, WORKING);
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

  await attempt(async () => {
    const view = await gh.readSubject(run.subject);
    // A human may have deleted the intro comment: the next run posts a new one.
    const intro = view.intro?.id === state.introCommentId ? view.intro : undefined;
    if (intro) {
      const marker = finishRun(parseMarker(intro.body), {
        runId: run.runId,
        succeeded: result === "success",
        input: state.input,
      });
      // A run that started after this one (a work run cancels a comment response) owns the subject
      // now: it handles the same input, so the 👀 stay, and it replies.
      if (!marker) return;
      await gh.updateComment(run.subject.repo, intro.id, renderIntro(introText(state.kind), marker));
    }
    // New input restarted the run: the next run handles it all, and replies.
    if (result === "cancelled" && hasNewInput(state.input, view.snapshot)) return;

    const replied = view.appPosts.some((nodeId) => !state.appPosts.includes(nodeId));
    if (result !== "success" || !replied)
      await attempt(() => gh.createComment(run.subject, fallbackReply(run.task, result)));
    // 👀 means working on it. What came in or changed during the run keeps its 👀 for the next one.
    for (const nodeId of eyesOnSeen(state.input, view.snapshot)) await attempt(() => gh.removeEyes(nodeId));
  });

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
