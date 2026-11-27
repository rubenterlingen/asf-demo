// The runs at work on the sandbox route, in Upstash Redis: Actions lists its own runs, and these
// are the rest. Each subject has a list of its runs at work, which the router reads with the
// Actions runs (lib/runs.ts runsAtWork), and each run a record of what its asf function and its
// end need. Node's own modules only: the router and a run's end on Actions both read the list.
import { command, type Redis } from "./lock.ts";
import type { CommentRef } from "./reply.ts";
import type { State } from "./base.ts";
import { repoPath, type SubjectRef } from "./subject.ts";
import type { TaskName } from "./tasks.ts";
import type { ToolScope } from "./tools/scope.ts";

/**
 * A run on the sandbox route, as its subject's list holds it: its ID, unique and later than any
 * Actions run's; its task and try; the working comment it was handed; when the router started
 * it; when its pass expires, after which it no longer counts as at work; and the command its agent
 * runs as, once that started.
 */
export type SandboxRun = {
  id: number;
  task: TaskName;
  try: number;
  workingComment: CommentRef;
  startedAt: string;
  expires: number;
  command?: string;
};

/** What a run's asf function and its end read: its subject, and once it began, its state and its tools' scope. */
export type RunRecord = SandboxRun & { subject: SubjectRef; state?: State; scope?: ToolScope };

const listKey = (subject: SubjectRef) => `asf-sandbox-runs-${repoPath(subject.repo)}-${subject.key}`;
const recordKey = (id: number) => `asf-sandbox-run-${String(id)}`;

/** How long Redis keeps a run's record: past its pass, for its end. */
const RECORD_MS = 24 * 3600_000;

/** The sandbox runs at work on the subject: those listed whose pass hasn't expired. */
export async function sandboxRunsOn(
  redis: Redis,
  subject: SubjectRef,
  now = Date.now(),
): Promise<SandboxRun[]> {
  const value = (await command(redis, "GET", listKey(subject))) as string | null;
  return value ? (JSON.parse(value) as SandboxRun[]).filter((run) => run.expires > now) : [];
}

async function writeList(redis: Redis, subject: SubjectRef, runs: SandboxRun[]): Promise<void> {
  if (!runs.length) {
    await command(redis, "DEL", listKey(subject));
    return;
  }
  const until = Math.max(...runs.map((run) => run.expires)) - Date.now();
  await command(redis, "SET", listKey(subject), JSON.stringify(runs), "PX", String(Math.max(until, 1)));
}

/**
 * Adds a new run to the subject's list, under the subject's lock, with an ID of its own: the time
 * in ms, or the next free one after it. Returns the run.
 */
export async function addSandboxRun(
  redis: Redis,
  subject: SubjectRef,
  run: Omit<SandboxRun, "id">,
): Promise<SandboxRun> {
  for (let id = Date.now(); ; id++) {
    const record: RunRecord = { ...run, id, subject };
    if (
      (await command(redis, "SET", recordKey(id), JSON.stringify(record), "NX", "PX", String(RECORD_MS))) !==
      "OK"
    ) {
      continue;
    }
    await writeList(redis, subject, [...(await sandboxRunsOn(redis, subject)), { ...run, id }]);
    return { ...run, id };
  }
}

export async function readRunRecord(redis: Redis, id: number): Promise<RunRecord | undefined> {
  const value = (await command(redis, "GET", recordKey(id))) as string | null;
  return value ? (JSON.parse(value) as RunRecord) : undefined;
}

/** Changes a run's record, and its entry in its subject's list while it is there. */
export async function updateRunRecord(redis: Redis, record: RunRecord): Promise<void> {
  await command(redis, "SET", recordKey(record.id), JSON.stringify(record), "PX", String(RECORD_MS));
  const runs = await sandboxRunsOn(redis, record.subject);
  if (runs.some((run) => run.id === record.id)) {
    const { id, task, workingComment, startedAt, expires, command: running } = record;
    const entry: SandboxRun = {
      id,
      task,
      try: record.try,
      workingComment,
      startedAt,
      expires,
      ...(running === undefined ? {} : { command: running }),
    };
    await writeList(
      redis,
      record.subject,
      runs.map((run) => (run.id === record.id ? entry : run)),
    );
  }
}

/** Takes a run off its subject's list: it is no longer at work. Its record stays, for a late read. */
export async function dropSandboxRun(redis: Redis, subject: SubjectRef, id: number): Promise<void> {
  await writeList(
    redis,
    subject,
    (await sandboxRunsOn(redis, subject)).filter((run) => run.id !== id),
  );
}
