// The task runs on a subject that GitHub Actions hasn't completed: queued, waiting or in progress.
import { GitHubError, isActiveStatus, type Asf } from "./github.ts";
import type { SubjectView } from "./tracker.ts";
import {
  hasAnyAttemptReplied,
  hasReplied,
  isYoungUnclaimed,
  parseRef,
  refOf,
  sameRef,
  workingComments,
  type CommentRef,
  type History,
  type WorkingComment,
} from "./reply.ts";
import { RedisError } from "./lock.ts";
import { sandboxRunsOn } from "./sandbox-runs.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";
import { isTask, TASKS, type TaskName } from "./tasks.ts";

/**
 * `try` is which try of its task the run is: 1, or more for a retry; `workingComment` is the
 * working comment the router handed it, when it did. `unread` marks a run Actions couldn't say
 * anything about, counted at work from its working comment: its attempt and try are guesses.
 */
export type TaskRun = {
  id: number;
  attempt: number;
  task: TaskName;
  try: number;
  workingComment?: CommentRef;
  unread?: true;
};

/**
 * A run the router has started that no one has named yet: all there is of it is its young
 * unclaimed working comment, which its tag says is `task`'s, posted at `since` by GitHub's clock.
 */
export type StartingRun = { starting: true; task: TaskName; workingComment: CommentRef; since: string };

/** A run at work on a subject: one Actions has named, or one that is starting. */
export type RunAtWork = TaskRun | StartingRun;

export const isStarting = (run: RunAtWork): run is StartingRun => "starting" in run;

/** The runs at work that Actions has named. */
export const named = (runs: RunAtWork[]): TaskRun[] => runs.filter((run): run is TaskRun => !isStarting(run));

/** A run attempt's name, as its replies' tag carries it: a re-run is a run of its own. */
export const attemptName = (run: { id: number | string; attempt: number | string }): string =>
  `${String(run.id)}-${String(run.attempt)}`;

/**
 * Whether a run's attempt has replied on the subject; for a run whose attempt is unknown
 * (`unread`), whether any attempt of it has.
 */
export const hasRunReplied = (history: History, run: TaskRun): boolean =>
  run.unread ? hasAnyAttemptReplied(history, run.id) : hasReplied(history, attemptName(run));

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

/** The working comment a task run's run-name names, as its last part: ` · comment <ref>`. */
export const workingCommentOf = (title: string): CommentRef | undefined =>
  parseRef(/ · comment (\S+)$/.exec(title)?.[1] ?? "");

/** A task's name from a run's workflow file's `path`. */
const taskOfPath = (path?: string): string | undefined => /([\w-]+)\.yml$/.exec(path ?? "")?.[1];

/**
 * A run as the Actions API shows it, as a task run: its task, try and working comment come from
 * the run-name every task workflow has, `<task> · <owner>/<name>#<number> · try <n> · comment
 * <working comment>`, or its task from its workflow file's `path`. A run from before the try was
 * in it is a first try. Undefined when it isn't a run of a task, or isn't on `where`, when given.
 *
 * Right after its start, GitHub can title a run with its workflow's name, not yet its run-name.
 * With `claimed`, the working comment on `where` that the run owns, such a run is a first try on
 * `where`, of the task its `path` names, or else the comment's tag.
 */
function taskRunOf(
  run: { id: number; attempt: number; title: string; path?: string },
  where?: string,
  claimed?: WorkingComment,
): TaskRun | undefined {
  const [named, on, tryPart] = run.title.split(" · ");
  if (on === undefined && claimed) {
    const task = [taskOfPath(run.path), claimed.task].find(
      (name): name is TaskName => name != null && isTask(name),
    );
    return task && { id: run.id, attempt: run.attempt, task, try: 1, workingComment: refOf(claimed) };
  }
  if (where !== undefined && on !== where) return undefined;
  const task = [named, taskOfPath(run.path)].find(
    (name): name is TaskName => name !== undefined && isTask(name),
  );
  if (!task) return undefined;
  const comment = workingCommentOf(run.title);
  return {
    id: run.id,
    attempt: run.attempt,
    task,
    try: Number(/^try (\d+)$/.exec(tryPart ?? "")?.[1] ?? 1),
    ...(comment ? { workingComment: comment } : {}),
  };
}

/** The task runs on the subject that the runs list, by status, shows, and those on the sandbox route. */
export async function activeRuns(asf: Asf, subject: SubjectRef): Promise<TaskRun[]> {
  const where = describeSubject(subject);
  // Redis down, the sandbox route's runs go unseen, as the lock does: a rare duplicate beats a lost event.
  const onSandbox = asf.redis
    ? await sandboxRunsOn(asf.redis, subject).catch((error: unknown) => {
        if (!(error instanceof RedisError)) throw error;
        console.error(`The sandbox runs on ${where} are unknown: ${error.message}`);
        return [];
      })
    : [];
  return [
    ...(await asf.gh.activeRuns(asf.repo)).flatMap((run) => taskRunOf(run, where) ?? []),
    ...onSandbox.map((run) => ({
      id: run.id,
      attempt: 1,
      task: run.task,
      try: run.try,
      workingComment: run.workingComment,
    })),
  ];
}

/**
 * The task runs at work on a subject, as `view` shows it. The runs list can leave out a run GitHub
 * has just created, so beside it this counts each run that owns a working comment there and that
 * Actions, asked by its ID, hasn't completed; and each young working comment no run has claimed
 * whose tag names its task, as a run that is starting.
 */
export async function runsAtWork(asf: Asf, subject: SubjectRef, view: SubjectView): Promise<RunAtWork[]> {
  const where = describeSubject(subject);
  const listed = await activeRuns(asf, subject);
  const comments = workingComments(view);
  const owners = new Map<number, WorkingComment>();
  for (const comment of comments) {
    const owner = ownerRunId(comment.run);
    if (owner !== undefined && !listed.some((run) => run.id === owner) && !owners.has(owner)) {
      owners.set(owner, comment);
    }
  }
  const read = await Promise.all(
    [...owners].map(([owner, comment]) => ownerAtWork(asf, owner, where, comment)),
  );
  const runs: RunAtWork[] = [...listed, ...read.flatMap((run) => run ?? [])];
  for (const comment of comments) {
    const { task } = comment;
    if (!isYoungUnclaimed(comment, view.readAt) || !task || !isTask(task)) continue;
    if (runs.some((run) => sameRef(run.workingComment, refOf(comment)))) continue;
    runs.push({ starting: true, task, workingComment: refOf(comment), since: comment.createdAt });
  }
  return runs;
}

/**
 * Run `id`, which owns `comment` on `where`, when Actions hasn't completed it. When Actions can't
 * say, the run counts as at work, as the task the comment's tag names: input waits rather than
 * start a second run beside it. The log says so.
 */
async function ownerAtWork(
  asf: Asf,
  id: number,
  where: string,
  comment: WorkingComment,
): Promise<TaskRun | undefined> {
  try {
    const run = await asf.gh.workflowRun(asf.repo, id);
    return isActiveStatus(run.status) ? taskRunOf(run, where, comment) : undefined;
  } catch (error) {
    // A run that's gone isn't at work.
    if (error instanceof GitHubError && error.status === 404) return undefined;
    const { task } = comment;
    if (!task || !isTask(task)) {
      console.error(
        `Run ${String(id)} on ${where} is unknown, and its working comment names no task:`,
        error,
      );
      return undefined;
    }
    console.error(`Run ${String(id)} on ${where} is unknown, so it counts as a ${task} at work:`, error);
    return { id, attempt: 1, task, try: 1, workingComment: refOf(comment), unread: true };
  }
}
