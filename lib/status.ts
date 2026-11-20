// The status comment and the labels around a run: begin() before the agent, end() after it.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { GitHub, Kind, SubjectView } from "./github.ts";
import { diffInput, parseMarker, renderStatus, startRun } from "./marker.ts";

export type Run = {
  task: string;
  repo: string;
  number: number;
  interruptible: boolean;
  runId: string;
  runUrl: string;
};

export type Result = "success" | "failed" | "cancelled";

/** What begin() hands to the later steps, through a file on the runner. */
export type State = { kind: Kind; statusCommentId: number; handled: string[] };

export async function readState(stateFile: string): Promise<State | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as State) : undefined;
}

const WORKING = "agent:working";
const INPUT_PENDING = "agent:input-pending";

const statusLine = (run: Run, state: string) => `**ASF** · \`${run.task}\` · ${state} · [run](${run.runUrl})`;

export async function begin(run: Run, gh: GitHub, view: SubjectView, stateFile: string): Promise<void> {
  const previous = parseMarker(view.status?.body);
  const marker = startRun(previous, view.snapshot, run);
  const body = renderStatus(statusLine(run, "🟡 running"), marker);

  let statusCommentId: number;
  if (view.status) {
    statusCommentId = view.status.id;
    await gh.updateComment(run.repo, statusCommentId, body);
  } else {
    statusCommentId = await gh.createComment(run.repo, run.number, body);
  }
  const state: State = {
    kind: view.kind,
    statusCommentId,
    handled: diffInput(previous, view.snapshot).handled,
  };
  await writeFile(stateFile, JSON.stringify(state));

  if (!run.interruptible) await gh.addLabel(run.repo, run.number, WORKING);
}

const OUTCOMES: Record<Result, string> = {
  success: "✅ done",
  failed: "❌ failed",
  cancelled: "⏹ cancelled",
};

export type EndOptions = {
  gh: GitHub;
  /** Sends the input-pending event to asf-demo. */
  dispatch: (payload: Record<string, unknown>) => Promise<void>;
  botLogin: string;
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
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
  };

  // Without state, begin() never got as far as the status comment or the labels.
  const state = await readState(options.stateFile);
  if (!state) return errors;

  let labels: string[] = [];
  await attempt(async () => {
    labels = await gh.labels(run.repo, run.number);
  });
  const pending = !run.interruptible && labels.includes(INPUT_PENDING);

  await attempt(async () => {
    const marker = parseMarker(await gh.readComment(run.repo, state.statusCommentId));
    // A run that started after this one (a work run cancels a comment response) owns the comment now.
    if (marker.current?.runId !== run.runId) return;
    marker.current = null;
    const line = statusLine(run, result ? OUTCOMES[result] : "⏹ stopped before the agent finished");
    const visible = pending ? `${line}\n\nPicking up the input that came in during this run.` : line;
    await gh.updateComment(run.repo, state.statusCommentId, renderStatus(visible, marker));
  });

  if (result === "success") {
    for (const nodeId of state.handled) await attempt(() => gh.swapEyesForRocket(nodeId));
  }

  // Only a task that isn't interruptible set agent:working, and only its input waits for it.
  if (!run.interruptible) await attempt(() => gh.removeLabel(run.repo, run.number, WORKING));
  if (pending) {
    await attempt(async () => {
      await gh.removeLabel(run.repo, run.number, INPUT_PENDING);
      await options.dispatch({
        repo: run.repo,
        number: run.number,
        kind: state.kind,
        event: "input-pending",
        action: null,
        actor: options.botLogin,
        label: null,
        comment_id: null,
        review_id: null,
      });
    });
  }

  return errors;
}
