// The status comment and the labels around a run: begin() before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { GitHubError, type GitHub, type SubjectView } from "./github.ts";
import {
  finishRun,
  markerText,
  parseMarker,
  renderStatus,
  startRun,
  type Change,
  type Seen,
} from "./marker.ts";
import { repoPath, type Kind, type SubjectRef } from "./subject.ts";
import { phrases } from "./tasks.ts";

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
  statusCommentId: number;
  toHandle: string[];
  input: Seen;
  changes: Change[];
};

export async function readState(stateFile: string): Promise<State | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as State) : undefined;
}

const WORKING = "agent:working";
export const INPUT_PENDING = "agent:input-pending";

/**
 * A status comment that says the chain guard paused the factory after `runs` runs, with the marker
 * exactly as it was: no run started, so the marker has nothing to record.
 */
export function stopStatus(body: string, runs: number): string {
  return `🤖 ASF paused after ${String(runs)} runs without your input. Reply to continue.\n\n${markerText(body)}`;
}

/** The status comment's visible line, in the agent's voice. It links no run: people in a target repo can't open them. */
function statusLine(task: string, result: Result | "running" | undefined): string {
  const { doing, done } = phrases(task);
  switch (result) {
    case "running":
      return `🤖 ASF is ${doing}…`;
    case "success":
      return `🤖 ASF ${done}.`;
    case "failed":
      return `🤖 ASF couldn't finish ${doing}.`;
    default:
      return `🤖 ASF stopped ${doing}.`;
  }
}

export async function begin(run: Run, gh: GitHub, view: SubjectView, stateFile: string): Promise<void> {
  const { marker, toHandle, input, changes } = startRun(parseMarker(view.status?.body), view.snapshot, run);
  const body = renderStatus(statusLine(run.task, "running"), marker);

  // Below newer comments, an edit goes unseen: post it again at the bottom, where people read.
  let statusCommentId: number;
  if (view.status?.last) {
    statusCommentId = view.status.id;
    await gh.updateComment(run.subject.repo, statusCommentId, body);
  } else {
    statusCommentId = await gh.createComment(run.subject, body);
    if (view.status) await gh.deleteComment(run.subject.repo, view.status.id);
  }
  const state: State = { kind: view.kind, statusCommentId, toHandle, input, changes };
  await writeFile(stateFile, JSON.stringify(state));

  if (!run.interruptible) await gh.addLabel(run.subject, WORKING);
}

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

  // Without state, begin() never got as far as the status comment or the labels.
  const state = await readState(options.stateFile);
  if (!state) return errors;

  // Only a task that isn't interruptible set agent:working, and only its input waits for it.
  const pending =
    !run.interruptible &&
    (await attempt(async () => (await gh.labels(run.subject)).includes(INPUT_PENDING), false));

  await attempt(async () => {
    // A newer run that moved the status comment to the bottom deleted this one, and owns the status now.
    const text = await gh.readComment(run.subject.repo, state.statusCommentId).catch((error: unknown) => {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    });
    if (text === undefined) return;
    const before = parseMarker(text);
    const marker = finishRun(before, {
      runId: run.runId,
      succeeded: result === "success",
      input: state.input,
    });
    // A run that started after this one (a work run cancels a comment response) owns the comment now.
    if (!marker) return;
    const line = statusLine(run.task, result);
    const visible = pending ? `${line} It will pick up what you wrote meanwhile.` : line;
    await gh.updateComment(run.subject.repo, state.statusCommentId, renderStatus(visible, marker));
  });

  if (result === "success") {
    for (const nodeId of state.toHandle) await attempt(() => gh.swapEyesForRocket(nodeId));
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
