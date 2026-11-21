// The task runs on a subject that GitHub Actions hasn't completed: queued, waiting or in progress.
import type { GitHub } from "./github.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { isTask, TASKS, type TaskName } from "./tasks.ts";

export type TaskRun = { id: number; attempt: number; task: TaskName };

/** A run attempt's name, as its replies' tag carries it: a re-run is a run of its own. */
export const attemptName = (run: { id: number | string; attempt: number | string }): string =>
  `${String(run.id)}-${String(run.attempt)}`;

/** Whether `a` began after `b`: a later run, or a later attempt of the same one. */
export const isLater = (a: { id: number; attempt: number }, b: { id: number; attempt: number }): boolean =>
  a.id > b.id || (a.id === b.id && a.attempt > b.attempt);

/** The concurrency group a task runs in; a task the table doesn't know runs on its own. */
export const groupOf = (task: string): string => (isTask(task) ? TASKS[task].group : task);

/** Reads them from the run-name every task workflow has: `<task> · <owner>/<name>#<number>`. */
export async function activeRuns(asf: GitHub, asfRepo: string, subject: SubjectRef): Promise<TaskRun[]> {
  const where = describeSubject(subject);
  const runs: TaskRun[] = [];
  for (const run of await asf.activeRuns(asfRepo)) {
    const [task, on] = run.title.split(" · ");
    if (on === where && task && isTask(task)) runs.push({ id: run.id, attempt: run.attempt, task });
  }
  return runs;
}
