// The task runs on a subject that GitHub Actions hasn't completed: queued, waiting or in progress.
import type { Asf } from "./github.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { isTask, TASKS, type TaskName } from "./tasks.ts";

/**
 * `try` is which try of its task the run is: 1, or more for a retry; `workingComment` is the
 * working comment the router handed it, when it did.
 */
export type TaskRun = { id: number; attempt: number; task: TaskName; try: number; workingComment?: number };

/** A run attempt's name, as its replies' tag carries it: a re-run is a run of its own. */
export const attemptName = (run: { id: number | string; attempt: number | string }): string =>
  `${String(run.id)}-${String(run.attempt)}`;

/**
 * The owner a working comment's tag names: a run, by its ID, so whichever attempt of it is at work
 * owns the comment, a re-run by hand too.
 */
export const ownerName = (run: { id: number }): string => String(run.id);

/**
 * The run a working comment's owner names, or undefined when no run has claimed it. A tag from
 * before owners were runs names an attempt, `<id>-<attempt>`: its run is the owner.
 */
export function ownerRunId(owner: string): number | undefined {
  const match = /^(\d+)(?:-\d+)?$/.exec(owner);
  return match ? Number(match[1]) : undefined;
}

/** Whether a working comment's owner is the run `runId`, whichever attempt of it is at work. */
export const isOwnedBy = (owner: string, runId: number): boolean => ownerRunId(owner) === runId;

/** Whether `a` began after `b`: a later run, or a later attempt of the same one. */
export const isLater = (a: { id: number; attempt: number }, b: { id: number; attempt: number }): boolean =>
  a.id > b.id || (a.id === b.id && a.attempt > b.attempt);

/** The concurrency group a task runs in; a task the table doesn't know runs on its own. */
export const groupOf = (task: string): string => (isTask(task) ? TASKS[task].group : task);

/** The working comment a task run's run-name names, as its last part: ` · comment <id>`. */
export function workingCommentOf(title: string): number | undefined {
  const id = Number(/ · comment (\d+)$/.exec(title)?.[1]);
  return id || undefined;
}

/**
 * Reads them from the run-name every task workflow has: `<task> · <owner>/<name>#<number> · try
 * <n> · comment <working comment>`. A run from before the try was in it is a first try.
 */
export async function activeRuns(asf: Asf, subject: SubjectRef): Promise<TaskRun[]> {
  const where = describeSubject(subject);
  const runs: TaskRun[] = [];
  for (const run of await asf.gh.activeRuns(asf.repo)) {
    const [task, on, tryPart] = run.title.split(" · ");
    if (on !== where || !task || !isTask(task)) continue;
    const comment = workingCommentOf(run.title);
    runs.push({
      id: run.id,
      attempt: run.attempt,
      task,
      try: Number(/^try (\d+)$/.exec(tryPart ?? "")?.[1] ?? 1),
      ...(comment ? { workingComment: comment } : {}),
    });
  }
  return runs;
}
