// The base around a run: its start (the routing step, the working comment, agent:working), the
// begin and end of each task (labels, the checklist, the push and the PR, the fallback reply), and
// the run's end (the retry, the stop for a human, the runs it starts on other subjects). The runner
// (lib/runner.ts) sequences the tasks in between. State passes from step to step of the job through
// a file on the runner; across runs, everything comes from the ticket tracker and the git host.
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { commentsOn } from "./comments.ts";
import type { Trigger } from "./trigger.ts";
import type { GitHub } from "./github.ts";
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import { changesSince } from "./input.ts";
import {
  checklistLines,
  handledBefore,
  pauseTag,
  replyTag,
  workingBody,
  workingComments,
  type Checklist,
  type ChecklistStep,
  type Mark,
} from "./reply.ts";
import { route, type Routed, type RouterContext } from "./router.ts";
import { marksOn, refMarks, type NewMark, type PendingMark, type PendingMarks } from "./pending.ts";
import { attemptName, MAX_TRIES, stepName, type DoneStep, type Step } from "./runs.ts";
import { describeSubject, repoPath, type Kind, type SubjectRef } from "./subject.ts";
import type { SubjectView } from "./tracker.ts";
import { namingTicket, trackerConfigOf, type Trackers } from "./trackers.ts";
import { pushBranch, type Push } from "./workspace.ts";
import {
  isFactoryPr,
  isTask,
  labelOf,
  prOf,
  queueOf,
  TASK_LABELS,
  tryAgainOf,
  type TaskName,
  workingText,
  workOf,
} from "./tasks.ts";

export type Run = {
  /** The subject the run is on: where its working comment is, and its concurrency. */
  subject: SubjectRef;
  /** The run on its host, and which attempt of it this is: a re-run is a run of its own. */
  runId: number;
  attempt: number;
  /** Which try this run is: 1, or more when a failed try started it. */
  try: number;
};

/** The run attempt's name, as its tags carry it. */
export const runName = (run: Run): string => attemptName({ id: run.runId, attempt: run.attempt });

/** How a task's agent ended: `timeout` when it ran out of its own time, `cancelled` when the job was. */
export type Result = "success" | "failed" | "timeout" | "cancelled";

/** How the run ended, for its end step; none while it works, or when it stopped without saying. */
export type RunEnd =
  | { kind: "done" }
  | { kind: "stopped" }
  | { kind: "limit"; why: string }
  | { kind: "failed"; result: Result; why?: string };

/** What the run's steps hand each other, through a file on the runner. */
export type RunState = {
  kind: Kind;
  /** The branch of the run's checkout: the only one the run pushes. */
  branch: string;
  /** When the run began, in ms: its time limit counts from here. */
  startedAt: number;
  /**
   * Which try the run is, when that isn't the one it was started as: a run that takes over a
   * working comment does that comment's pending try (`WorkingComment.tries`).
   */
  tries?: number;
  /** The run's working comment on its subject; none when posting it failed. */
  workingComment?: number;
  /** The steps done, the one at work last when the run isn't over. */
  checklist: Checklist;
  /** What the steps done did, beside the checklist. */
  done: DoneStep[];
  /** The step at work, or the next one; none once the run is over. */
  current?: Step;
  /** Whether the target's `factory:setup` ran. */
  setupRan?: boolean;
  /** The retro tickets the run filed so far. */
  retroTickets: number;
  /**
   * The other subjects whose runs this run starts: a hand-off to a task there, with its
   * instruction, or work the routing step found in the queue beside the run's first step. Each
   * gets a pending mark, and its queue a run, at settle (Q267) or at the end; one comes off once
   * its mark is written.
   */
  starts: Start[];
  /** The queue the run waited in; none where its caller named none. */
  queue?: string;
  /** The pending marks whose work the run does (lib/router.ts): deleted once it's done or handed on. */
  marks?: PendingMark[];
  /** Where in `done` new input last woke the run as it listened: its repeat limits count from there. */
  woke?: number;
  end?: RunEnd;
};

export async function readState(stateFile: string): Promise<RunState | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as RunState) : undefined;
}

/** Writes the state whole or not at all: a reader never sees a file half written. */
export async function writeState(stateFile: string, state: RunState): Promise<void> {
  const temp = `${stateFile}.tmp`;
  await writeFile(temp, JSON.stringify(state));
  await rename(temp, stateFile);
}

/** The queues a run starts runs in, each with the subject and try its dispatch names. */
type Queues = Map<string, { subject: SubjectRef; try: number }>;

/** A run that a run starts on another subject: a hand-off's task and instruction there, or none. */
export type Start = SubjectRef & { task?: TaskName; note?: string };

/**
 * What the base works with: the router's clients, and where the run's state goes. With
 * `markWriter`, the run's name, the run keeps pending marks (lib/pending.ts) in its subject's repo.
 */
export type BaseContext = RouterContext & { stateFile: string; markWriter?: string };

/** The target repo's pending marks, as the context's client writes them; none without a writer. */
export const marksOf = (ctx: BaseContext, subject: SubjectRef): PendingMarks | undefined =>
  ctx.markWriter === undefined ? undefined : refMarks(ctx.gh, subject.repo, ctx.markWriter);

/** A mark as a new one, in `queue`. */
const anew = (mark: PendingMark, queue = mark.queue): NewMark => ({
  queue,
  subject: mark.subject,
  try: mark.try,
  ...(mark.trigger ? { trigger: mark.trigger } : {}),
  ...(mark.task ? { task: mark.task } : {}),
  ...(mark.note ? { note: mark.note } : {}),
});

/**
 * Does what routing decided for the marks right away: a mark whose subject waits in another queue
 * moves there (written there, then deleted here), as does the trigger of a run `requeued`, and a
 * spent mark is deleted. The queues marks moved to get a run each. Returns the errors.
 */
export async function handMarksOn(
  marks: PendingMarks,
  routed: Routed,
  host: Host,
  requeued?: NewMark,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const queues = new Map<string, SubjectRef>();
  for (const { mark, queue } of routed.moves ?? []) {
    try {
      await marks.write(anew(mark, queue));
      queues.set(queue, mark.subject);
      await marks.remove(mark);
      console.log(`Moved the mark on ${describeSubject(mark.subject)} to ${queue}.`);
    } catch (error) {
      errors.push(error);
    }
  }
  if (requeued && !queues.has(requeued.queue)) {
    try {
      await marks.write(requeued);
      queues.set(requeued.queue, requeued.subject);
    } catch (error) {
      errors.push(error);
    }
  }
  for (const mark of routed.spent ?? [])
    await marks.remove(mark).catch((error: unknown) => errors.push(error));
  for (const [queue, subject] of queues)
    await host.startRun(subject, 1, queue).catch((error: unknown) => errors.push(error));
  return errors;
}

/** A checklist step's subject, in the run's repo. */
const subjectOf = (run: Run, step: ChecklistStep): SubjectRef => ({ repo: run.subject.repo, key: step.key });

/** How the checklist names a step: by its task, and its subject when that isn't the run's. */
const nameFor =
  (run: Run) =>
  (step: ChecklistStep): string =>
    isTask(step.task) ? stepName({ task: step.task, subject: subjectOf(run, step) }, run.subject) : step.task;

/** The run as the state says it is: the try it does, when it took over a working comment's. */
export const triedRun = (run: Run, state: Pick<RunState, "tries">): Run =>
  state.tries === undefined ? run : { ...run, try: state.tries };

/** The working comment's body for the run's state, with `line` on top. */
export const workingNow = (run: Run, state: RunState, line: string): string =>
  workingBody(line, String(run.runId), {
    task: state.current?.task ?? state.checklist.steps.at(-1)?.task ?? "",
    checklist: state.checklist,
    name: nameFor(run),
    tries: state.tries ?? run.try,
  });

/** Rewrites the run's working comment; a comment that's gone stays gone. */
export async function showWorking(ctx: BaseContext, run: Run, state: RunState, line: string): Promise<void> {
  if (state.workingComment === undefined) return;
  const tracker = ctx.trackers.of(run.subject);
  try {
    await tracker.updateComment(run.subject, state.workingComment, workingNow(run, state, line));
  } catch (error) {
    console.error("Updating the working comment failed:", error);
  }
}

/**
 * Starts a run on `trigger`: the routing step, then, when it picked a first step, the workspace
 * (`prepare`, which returns the run's branch), the working comment with its checklist, and
 * agent:working. A run the factory started itself carries on from its earlier try's working
 * comment. Writes the run's state, with `startedAt` as when the run began, and returns the router's
 * line; with no first step it writes none, and the run does nothing more.
 */
export async function beginRun(
  run: Run,
  trigger: Trigger,
  ctx: BaseContext & { host?: Host },
  prepare: (step: Step, view: SubjectView) => Promise<string>,
  startedAt = Date.now(),
): Promise<string> {
  const marks = ctx.queue ? marksOf(ctx, run.subject) : undefined;
  const pending = marks && ctx.queue ? await marks.list(ctx.queue) : undefined;
  const routed = await route(trigger, { ...ctx, ...(pending ? { pending } : {}) });
  if (marks && ctx.host) for (const error of await handMarksOn(marks, routed, ctx.host)) console.error(error);
  const { step } = routed;
  if (!step) return routed.line;
  // The routing step made the subject whose state asked for work the run's (runner/bin/route.ts).
  // When the state changed since, the queue's next run does the work this one picked: its marks
  // stay, the picked subject gets one if it has none, and a run starts in the queue (M2).
  if (routed.subject && routed.subject.key !== run.subject.key) {
    const line = `${routed.line} The routing step picked ${describeSubject(run.subject)}: the queue's next run does this.`;
    if (!marks || !ctx.host || !ctx.queue) return line;
    const picked = routed.subject;
    try {
      if (!marksOn(pending ?? [], picked).length)
        await marks.write({ queue: ctx.queue, subject: picked, try: 1 });
      await ctx.host.startRun(picked, 1, ctx.queue);
    } catch (error) {
      console.error("Starting the queue's next run failed; its marks stay for the sweep:", error);
    }
    return line;
  }
  const tracker = ctx.trackers.of(run.subject);
  const view = await tracker.read(run.subject);
  const stepView =
    step.subject.key === run.subject.key ? view : await ctx.trackers.of(step.subject).read(step.subject);
  const branch = await prepare(step, stepView);

  const earlier = routed.resumes?.checklist;
  const before = earlier ? earlier.steps.slice(0, earlier.done) : [];
  // A run that takes a working comment over does its pending try, not the one it was started as;
  // else the try its subject's marks ask for: tries count per subject (M1).
  const tries = routed.resumes?.tries ?? routed.try;
  const state: RunState = {
    ...(tries !== undefined && tries !== run.try ? { tries } : {}),
    kind: view.kind,
    branch,
    startedAt,
    checklist: { steps: [...before, { task: step.task, key: step.subject.key }], done: before.length },
    done: before.flatMap((s) => (isTask(s.task) ? [{ task: s.task, subject: subjectOf(run, s) }] : [])),
    // What a failed try left for the step it failed at (lib/runner.ts doTasks).
    current: earlier?.notes ? { ...step, note: earlier.notes } : step,
    retroTickets: 0,
    // The queue's other work: the run waiting in the queue when this one ends does it.
    starts: [...(routed.pending ?? [])],
    ...(ctx.queue ? { queue: ctx.queue } : {}),
    ...(routed.consumes ? { marks: routed.consumes } : {}),
  };
  // One run at a time works on a subject, so every working comment there but the one this run
  // carries on from is left over from a run that ended without its end step.
  const comments = commentsOn(tracker, ctx.gh, run.subject);
  for (const left of workingComments(view)) {
    if (left.commentId === routed.resumes?.commentId) continue;
    await comments.delete(left.commentId, left.thread).catch((error: unknown) => {
      console.error("Deleting a leftover working comment failed:", error);
    });
  }
  const body = workingNow(run, state, workingText(step.task));
  try {
    const resumed =
      routed.resumes && (await tracker.updateComment(run.subject, routed.resumes.commentId, body));
    state.workingComment = resumed ? routed.resumes?.commentId : await tracker.comment(run.subject, body);
  } catch (error) {
    console.error("The working comment failed:", error);
  }
  // The notes a run left as it stopped are this step's now: they come off its note, which stays.
  if (routed.paused) {
    const { commentId, text } = routed.paused;
    await tracker
      .updateComment(run.subject, commentId, `${text}\n\n${pauseTag()}`)
      .catch((error: unknown) => {
        console.error("Taking the notes off the stopped run's note failed:", error);
      });
  }
  await tracker.addLabel(run.subject, WORKING);
  // A ticket a person started with a task label stays the factory's once that label comes off.
  if (view.kind === "ticket" && !view.labels.includes("agent")) await tracker.addLabel(run.subject, "agent");
  await writeState(ctx.stateFile, state);
  return routed.line;
}

/**
 * How far before its first read a task counts as started. GitHub can answer a read without a
 * comment saved a moment before it, so input from just before the read isn't counted as handled.
 */
export const READ_MARGIN_MS = 5000;

/** The tag that ends each of a task's replies. */
export const taskTag = (run: Run, task: string, startedAt: string, mark: Mark | null): string =>
  replyTag({ run: runName(run), startedAt, mark, task, tries: run.try });

/** Starts `step`: its task label on its subject, the others off, and the checklist shows it at work. */
export async function beginTask(ctx: BaseContext, run: Run, state: RunState, step: Step): Promise<void> {
  const tracker = ctx.trackers.of(step.subject);
  const label = labelOf(step.task);
  const view = await tracker.read(step.subject);
  for (const other of TASK_LABELS) {
    if (other !== label && view.labels.includes(other)) await tracker.removeLabel(step.subject, other);
  }
  if (!view.labels.includes(label)) await tracker.addLabel(step.subject, label);
  // A step a failed try left marked starts again.
  const at = state.checklist.steps[state.checklist.done];
  if (at?.end === "failed") delete at.end;
  await showWorking(ctx, run, state, workingText(step.task));
}

/** Where the run's PR delivery goes: the git host, and how to push from the checkout. */
export type Delivery = {
  gh: GitHub;
  trackers: Trackers;
  /** The App's login: a PR from the run's branch is the factory's only when the App opened it. */
  appLogin: string;
  workspace: Omit<Push, "subject" | "branch">;
};

/**
 * The PR as its ticket's tracker shows it: `#9` on GitHub, which links it there; on Jira, where
 * `#9` is plain text, a link to the PR.
 */
function prReference(subject: SubjectRef, serverUrl: string, number: number): string {
  if (trackerConfigOf(subject).kind !== "jira") return `#${String(number)}`;
  const path = `${repoPath(subject.repo)}#${String(number)}`;
  return `[${path}](${serverUrl}/${repoPath(subject.repo)}/pull/${String(number)})`;
}

/**
 * Delivers a task's work, which the agent committed but can't push: pushes the run's branch when
 * it has new commits, then, for a task with a PR, opens the PR it staged with `open_pr` or edits
 * the open one's body, and with the task's reply says which. Returns whether it pushed, and the PR.
 */
export async function deliver(
  step: Step,
  state: RunState,
  delivery: Delivery,
  tag: string,
  file: { title: string; body: string } | undefined,
): Promise<{ pushed: boolean; pr?: SubjectRef }> {
  const { gh } = delivery;
  const { repo } = step.subject;
  const pushed = await pushBranch({ ...delivery.workspace, subject: step.subject, branch: state.branch });
  const pr = prOf(step.task);
  if (!pushed || !pr) return { pushed };
  // A person's PR from the branch is theirs: the factory never writes over it (lib/tasks.ts isFactoryPr).
  const open = (await gh.pullsFrom(repo, state.branch)).find(
    (p) => p.open && isFactoryPr(p, delivery.appLogin),
  );
  let reply: string;
  let number: number;
  const serverUrl = delivery.workspace.serverUrl;
  if (open) {
    number = open.number;
    if (file) await gh.editPullBody({ repo, number }, file.body);
    reply = `I updated ${prReference(step.subject, serverUrl, number)}.`;
  } else {
    if (!file) throw new Error(`${step.task} pushed ${state.branch}, but left no PR for it.`);
    // A ticket's PR names it as its tracker links them: a Jira ticket's key starts the title.
    const pull = state.kind === "ticket" ? namingTicket(file, step.subject) : file;
    number = await gh.openPull(repo, { ...pull, head: state.branch, base: await gh.defaultBranch(repo) });
    await gh.addLabel({ repo, number }, "agent");
    reply = `I opened ${prReference(step.subject, serverUrl, number)}.`;
  }
  if (pr.reply) await delivery.trackers.of(step.subject).comment(step.subject, `${reply}\n\n${tag}`);
  return { pushed, pr: { repo, key: String(number) } };
}

/** The fallback reply of a task that ended without its own: it finished, or it couldn't. */
export function fallbackReply(task: string, result: Result, tries: number): string {
  if (result === "success") return `I've finished ${workOf(task)}.`;
  const after = tries > 1 ? ` after ${String(tries)} tries` : "";
  return `I couldn't finish ${workOf(task)}${after}. ${tryAgainOf(task)}`;
}

/** A task is over: its label comes off its subject, and the checklist ticks it. */
export async function endTask(ctx: BaseContext, run: Run, state: RunState, step: Step): Promise<void> {
  await ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task));
  state.checklist.done = state.checklist.steps.length;
}

/** The host the factory's runs run on, as the core reaches it: how to start one. */
export type Host = {
  /**
   * Starts a run of the factory on `subject`, as try `tryNumber`, in the subject's `queue`
   * (lib/tasks.ts queueOf): a resume, as the router reads it, unless `trigger` gives the trigger
   * it starts on, as JSON (lib/trigger.ts triggerJson), as for a run requeued from another queue.
   */
  startRun: (subject: SubjectRef, tryNumber: number, queue: string, trigger?: string) => Promise<void>;
};

/**
 * Shows a run that ended well, or at a limit, as ended, before the runner listens (lib/runner.ts)
 * and again in its end, where it changes nothing more. Done: the working comment goes. A limit: the
 * working comment becomes the note of where the run stopped, and the subject gets `needs-human`.
 * Either way, the labels come off. With a `host`, a done run also starts the runs its hand-offs to
 * other subjects asked for (Q267): at settle, not after the warm window; one started comes off
 * `state.starts`, so the end doesn't start it again. Each part runs even when an earlier one
 * fails; the errors are returned.
 */
export async function settleRun(
  ctx: BaseContext,
  run: Run,
  state: RunState,
  host?: Host,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const attempt = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      errors.push(error);
      return undefined;
    }
  };
  const tracker = ctx.trackers.of(run.subject);
  if (state.end?.kind === "limit") {
    // What the run left for its next step stays with the note, for the plan that carries on.
    const body = pauseBody(run, state, state.end.why, state.checklist.notes);
    const kept =
      state.workingComment !== undefined &&
      (await attempt(() => tracker.updateComment(run.subject, state.workingComment ?? 0, body)));
    if (!kept) state.workingComment = await attempt(() => tracker.comment(run.subject, body));
    await attempt(() => tracker.addLabel(run.subject, NEEDS_HUMAN));
  } else if (state.workingComment !== undefined) {
    const id = state.workingComment;
    const deleted = await attempt(async () => {
      await commentsOn(tracker, ctx.gh, run.subject).delete(id);
      return true;
    });
    if (deleted) delete state.workingComment;
  }
  await attempt(() => tracker.removeLabel(run.subject, WORKING));
  const step = state.current ?? state.done.at(-1);
  if (step) await attempt(() => ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task)));
  if (host && state.end?.kind === "done") errors.push(...(await startRuns(ctx, state, host)));
  return errors;
}

/**
 * Hands on `state.starts`: each gets a pending mark in its subject's queue, with a hand-off's task
 * and instruction (M4), unless a plain mark is there already, and comes off; then each of those
 * queues, and the queues in `also`, gets a run, as try 1, one per queue: GitHub keeps one run
 * waiting per queue, and that run routes for every subject and mark in it. Whenever a hand-off
 * comes, its queue gets a run (L1). One whose mark failed stays for the end to try again; a run
 * that fails to start leaves its mark for the sweep.
 */
async function startRuns(
  ctx: BaseContext,
  state: RunState,
  host: Host,
  also: Queues = new Map(),
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const queues: Queues = new Map(also);
  const left: Start[] = [];
  const listed = new Map<string, PendingMark[]>();
  for (const start of state.starts) {
    try {
      const queue = await queueFor(ctx, start);
      const subject = { repo: start.repo, key: start.key };
      const marks = marksOf(ctx, subject);
      if (marks) {
        const there = listed.get(queue) ?? (await marks.list(queue));
        listed.set(queue, there);
        if (start.task || !marksOn(there, subject).length) {
          const mark = await marks.write({
            queue,
            subject,
            try: 1,
            ...(start.task ? { task: start.task } : {}),
            ...(start.note ? { note: start.note } : {}),
          });
          there.push(mark);
        }
      }
      if (!queues.has(queue)) queues.set(queue, { subject, try: 1 });
    } catch (error) {
      errors.push(error);
      left.push(start);
    }
  }
  state.starts = left;
  for (const [queue, { subject, try: tryNumber }] of queues) {
    try {
      await host.startRun(subject, tryNumber, queue);
      console.log(`Started a run on ${describeSubject(subject)}, in ${queue}.`);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

/**
 * The run's work is done, or handed on as a new mark: the marks it did the work of go. Then the
 * queue it waited in gets a run when marks are left there, as ones that came while it worked.
 */
async function marksDone(ctx: BaseContext, run: Run, state: RunState): Promise<Queues> {
  const marks = marksOf(ctx, run.subject);
  const queues: Queues = new Map();
  if (!marks) return queues;
  for (const mark of state.marks ?? []) await marks.remove(mark);
  delete state.marks;
  // Only a run that read its queue's marks took its share of them: one without a queue leaves
  // them to the run that routes them.
  if (state.queue === undefined) return queues;
  const [left] = await marks.list(state.queue);
  if (left) queues.set(state.queue, { subject: left.subject, try: 1 });
  return queues;
}

/** The queue `subject`'s runs wait in, as its tracker shows the subject. */
async function queueFor(ctx: BaseContext, subject: SubjectRef): Promise<string> {
  const view = await ctx.trackers.of(subject).read(subject);
  return queueOf(subject, view, ctx.appLogin);
}

/** The note of where a run stopped at a limit (`why`), as settleRun writes it, with `notes` in its tag. */
const pauseBody = (run: Run, state: RunState, why: string, notes?: string): string =>
  `I've stopped here: ${why}. Reply to carry on.\n\n${checklistOf(run, state)}\n\n${pauseTag(notes)}`;

/** The notes a run left at a limit are taken: they come off its pause's note, which stays. */
export async function notesTaken(ctx: BaseContext, run: Run, state: RunState, why: string): Promise<void> {
  if (state.workingComment === undefined) return;
  await ctx.trackers
    .of(run.subject)
    .updateComment(run.subject, state.workingComment, pauseBody(run, state, why))
    .catch((error: unknown) => {
      console.error("Taking the notes off the stopped run's note failed:", error);
    });
}

/**
 * Wakes a settled run for its next step, on new input while it listened: `needs-human` comes off,
 * as the input lifts it (lib/router.ts), and agent:working and a working comment go back on.
 */
export async function wakeRun(ctx: BaseContext, run: Run, state: RunState): Promise<void> {
  const tracker = ctx.trackers.of(run.subject);
  const view = await tracker.read(run.subject);
  if (view.labels.includes(NEEDS_HUMAN)) await tracker.removeLabel(run.subject, NEEDS_HUMAN);
  const task = state.current?.task;
  try {
    state.workingComment = await tracker.comment(
      run.subject,
      workingNow(run, state, task ? workingText(task) : ""),
    );
  } catch (error) {
    console.error("The working comment failed:", error);
    delete state.workingComment;
  }
  await tracker.addLabel(run.subject, WORKING);
}

/**
 * Ends the run, after a success, a limit, a failure or a cancellation; each part runs even when an
 * earlier one fails, and the errors are returned, so the caller can fail the step.
 *
 * - Done: settled (settleRun), and the other subjects a task handed off to get their runs.
 * - A limit: settled.
 * - Stopped by a person: the working comment and the labels go.
 * - A failure that isn't the last try: the working comment and the labels stay for the next try,
 *   which this end starts, and which carries on from the checklist's first step not done.
 * - The last try's failure, a cancellation, or a retry that can't be started: the working comment
 *   becomes the fallback reply, which leaves the input unanswered; after a failure, `needs-human`.
 *
 * However it ends, `state.starts` get their runs, one per queue (startRuns): the hand-offs, and the
 * queue's work the routing step found beside the run's first step, which no run would do else.
 */
export async function endRun(
  ctx: BaseContext,
  started: Run,
  host: Host,
  job: { cancelled?: boolean; ranTasks?: boolean } = { ranTasks: true },
): Promise<unknown[]> {
  const errors: unknown[] = [];
  const attempt = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      errors.push(error);
      return undefined;
    }
  };
  const state = await readState(ctx.stateFile);
  // Without state, the routing step started nothing.
  if (!state) return errors;
  const run = triedRun(started, state);
  const tracker = ctx.trackers.of(run.subject);
  // A run that stopped without its end: a cancel the job's signal recorded is a cancel (M3); one
  // whose tasks ran and stopped is a failure. One that can't be told apart, as one stopped before
  // its tasks ran, keeps its marks and its working comment for the sweep, rather than retry blindly.
  if (!state.end && !job.cancelled && !job.ranTasks) {
    console.log("The run stopped before its tasks, and why is unknown: its marks stay, for the sweep.");
    errors.push(...(await startRuns(ctx, state, host)));
    return errors;
  }
  const end: RunEnd = state.end ?? {
    kind: "failed",
    result: job.cancelled ? "cancelled" : "failed",
    why: job.cancelled ? "the job was cancelled" : "the run stopped without its end",
  };
  const finish = async () => {
    const queues = await attempt(() => marksDone(ctx, run, state));
    errors.push(...(await startRuns(ctx, state, host, queues)));
  };
  const step = state.current ?? state.done.at(-1);
  const comments = commentsOn(tracker, ctx.gh, run.subject);

  const labelsOff = async () => {
    await attempt(() => tracker.removeLabel(run.subject, WORKING));
    if (step)
      await attempt(() => ctx.trackers.of(step.subject).removeLabel(step.subject, labelOf(step.task)));
  };

  // A person stopped the run, and its reply said what it did: nothing more starts on its subject,
  // but the queue's other work, and the hand-offs, still get their runs.
  if (end.kind === "stopped") {
    if (state.workingComment !== undefined) await attempt(() => comments.delete(state.workingComment ?? 0));
    await labelsOff();
    await finish();
    return errors;
  }

  if (end.kind === "limit") {
    errors.push(...(await settleRun(ctx, run, state)));
    await finish();
    return errors;
  }

  if (end.kind === "done") {
    errors.push(...(await settleRun(ctx, run, state)));
    // Input on a ticket's PR since its run's last task boundary, or on the run's own subject, that
    // no task answered came while it worked: the run waiting behind this one may find it, but a
    // safety net starts a run for it all the same.
    const pr =
      state.kind === "ticket" ? await attempt(() => unansweredPr(ctx, run, state.branch)) : undefined;
    const own = await attempt(() => unanswered(ctx, run.subject));
    for (const subject of [pr, own ? run.subject : undefined]) {
      if (subject && !state.starts.some((s) => s.key === subject.key)) state.starts.push(subject);
    }
    await finish();
    return errors;
  }

  // A failure: the next try carries on from the checklist, unless this was the last, or the job was cancelled by hand.
  if (end.why) console.error(`The run failed: ${end.why}`);
  if (end.result !== "cancelled" && run.try < MAX_TRIES) {
    const retried = await attempt(async () => {
      // The retry's own try is on the comment, for a run that takes it over first, and on its
      // mark, written before the retry starts: a retry that GitHub cancels, or that fails to
      // start, is done by the queue's next run, or the sweep's.
      state.tries = run.try + 1;
      await showWorking(ctx, run, state, "Something went wrong: I'm trying again…");
      const queue = await queueFor(ctx, run.subject);
      await marksOf(ctx, run.subject)?.write({ queue, subject: run.subject, try: run.try + 1 });
      return queue;
    });
    if (retried) {
      const queues: Queues = (await attempt(() => marksDone(ctx, run, state))) ?? (new Map() as Queues);
      // The retry routes for its whole queue: the queue's other work is its too.
      queues.set(retried, { subject: run.subject, try: run.try + 1 });
      const failed = await startRuns(ctx, state, host, queues);
      errors.push(...failed);
      console.log(`Started try ${String(run.try + 1)} on ${describeSubject(run.subject)}.`);
      return errors;
    }
  }
  const task = step?.task ?? "this";
  const tag = taskTag(run, task, new Date(state.startedAt - READ_MARGIN_MS).toISOString(), "failed");
  const body = `${fallbackReply(task, end.result === "success" ? "failed" : end.result, run.try)}\n\n${tag}`;
  if (state.workingComment !== undefined) await attempt(() => comments.delete(state.workingComment ?? 0));
  await attempt(() =>
    (step ? ctx.trackers.of(step.subject) : tracker).comment(step?.subject ?? run.subject, body),
  );
  if (end.result !== "cancelled") await attempt(() => tracker.addLabel(run.subject, NEEDS_HUMAN));
  await labelsOff();
  // The run's own subject waits for a human, or the person who cancelled it; the queue's other
  // work, and the hand-offs, don't.
  await finish();
  return errors;
}

/**
 * The open PR from a ticket run's branch, as `unhandled` when it has human input no reply has
 * handled: input on that PR waits for the ticket's run, which reads it at each task boundary. As
 * `moved` when its head moved since the factory's last review of it, whoever pushed (Q240).
 */
export async function prInput(
  ctx: RouterContext,
  run: Run,
  branch: string,
): Promise<{ unhandled?: SubjectRef; moved?: SubjectRef }> {
  const { repo } = run.subject;
  const open = (await ctx.gh.pullsFrom(repo, branch)).find((p) => p.open && isFactoryPr(p, ctx.appLogin));
  if (!open) return {};
  const pr = { repo, key: String(open.number) };
  const view = await ctx.trackers.of(pr).read(pr);
  const reviewed = view.conversation.filter((e) => e.kind === "review" && e.byApp && e.commit).at(-1)?.commit;
  return {
    ...(changesSince(handledBefore(view), view.snapshot).length ? { unhandled: pr } : {}),
    ...(reviewed && reviewed !== open.headOid ? { moved: pr } : {}),
  };
}

/** The open PR from a ticket run's branch, when it has human input no reply has handled. */
export const unansweredPr = async (
  ctx: RouterContext,
  run: Run,
  branch: string,
): Promise<SubjectRef | undefined> => (await prInput(ctx, run, branch)).unhandled;

/** Whether an open subject has human input no reply has handled. */
async function unanswered(ctx: RouterContext, subject: SubjectRef): Promise<boolean> {
  const view = await ctx.trackers.of(subject).read(subject);
  return view.open && changesSince(handledBefore(view), view.snapshot).length > 0;
}

/** The run's checklist as Markdown, nothing at work: for the note of where it stopped, and a stop's reply. */
export const checklistOf = (run: Run, state: RunState): string =>
  checklistLines(state.checklist, nameFor(run), false);
