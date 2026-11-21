// The task runs on a subject that GitHub Actions hasn't completed: queued, waiting or in progress.
import type { GitHub } from "./github.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { isTask, type TaskName } from "./tasks.ts";

export type TaskRun = { id: number; task: TaskName };

/** Reads them from the run-name every task workflow has: `<task> · <owner>/<name>#<number>`. */
export async function activeRuns(asf: GitHub, asfRepo: string, subject: SubjectRef): Promise<TaskRun[]> {
  const where = describeSubject(subject);
  const runs: TaskRun[] = [];
  for (const run of await asf.activeRuns(asfRepo)) {
    const [task, on] = run.title.split(" · ");
    if (on === where && task && isTask(task)) runs.push({ id: run.id, task });
  }
  return runs;
}
