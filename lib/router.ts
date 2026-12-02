// The router: the routing step at the start of each run, the first step of its job. The trigger
// only names the subject to look at, and who caused it: the router checks the trigger, then reads
// every subject in the trigger's queue (lib/tasks.ts queueOf) as it stands, and picks the run's
// first task from their state, or says why the run does nothing. One run per queue is at work at a
// time, and the next waits for it, so the router needs no lock. GitHub keeps one run waiting per
// queue, the newest, and cancels the one it replaces: that run routes for the whole queue it
// waited in, from its subjects' state and every pending mark there (lib/pending.ts), whether its
// trigger is accepted, rejected or requeued, so what the cancelled run was for is done.
import { isInputTrigger, type Trigger } from "./trigger.ts";
import { admit, withAsked, withMarks, type Asks } from "./admit.ts";
import type { Checklist, PendingMark } from "./pending.ts";
import type { GitHub } from "./github.ts";
import { changesSince } from "./input.ts";
import { NEEDS_HUMAN, RETRO_TICKET } from "./labels.ts";
import { isFactorySubject, isPush, rejection } from "./rejection.ts";
import { handledBefore, hasDone, pausedNote, type PausedNote } from "./reply.ts";
import type { Step } from "./runs.ts";
import { describeSubject, ticketOfBranch, type SubjectRef } from "./subject.ts";
import {
  afterCloseOf,
  isFactoryPr,
  isTask,
  labelOf,
  ownerOfBranch,
  queueOf,
  TASKS,
  type TaskName,
} from "./tasks.ts";
import type { SubjectView } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";

export type RouterContext = {
  /** The App's client for the trigger's target repo: the git host. */
  gh: GitHub;
  /** The target repo's ticket trackers: the router reads a subject from its own, and writes it through it. */
  trackers: Trackers;
  appLogin: string;
  /**
   * The queue the run waited in, as its caller built it from the trigger; none where the run
   * doesn't check it. The run does that queue's work, whatever its trigger; one in another queue
   * than its subject's also starts a run there.
   */
  queue?: string;
  /**
   * The pending marks in `queue` (lib/pending.ts), which the run routes beside its trigger; none
   * where the run reads none. With them, a resume of the run's own asks for nothing but the queue's
   * work: the marks say which subjects the factory itself asked a run for.
   */
  pending?: PendingMark[];
};

/**
 * What routing decided, as a line for the log: the run's first step, or none, and the subject the
 * run is on, whose state asked for the step: the trigger's, or another in its queue. A resume also
 * carries the checklist of the earlier try's mark it carries on from. `requeue` names the subject's
 * own queue, when the run waited in another: a run there does the work instead.
 */
export type Routed = {
  line: string;
  step?: Step;
  subject?: SubjectRef;
  resumes?: Checklist;
  /** The note of a run that stopped at a limit, whose notes the step takes: the run takes them off it. */
  paused?: PausedNote;
  requeue?: string;
  /** The other subjects in the queue whose state asks for work too: the queue's next run does it. */
  pending?: SubjectRef[];
  /** The try the run's subject's marks ask for: tries count per subject. None without marks. */
  try?: number;
  /** The marks the run does the work of: deleted once that work is done or handed on. */
  consumes?: PendingMark[];
  /** The marks that ask for nothing now: deleted at once. */
  spent?: PendingMark[];
  /** The marks whose subject waits in another queue: they move there, and a run starts there. */
  moves?: { mark: PendingMark; queue: string }[];
};

const ended = (line: string): Routed => ({ line });

/** The input on a subject no reply has handled yet. */
const unhandled = (view: SubjectView) => changesSince(handledBefore(view), view.snapshot);

/** The task human input goes to, on a ticket or a PR (Q281). */
const INPUT_TASK: TaskName = "plan";

/** The task that looks back on a closed PR. */
const AFTER_CLOSE = (Object.keys(TASKS) as TaskName[]).find((task) => afterCloseOf(task));

/**
 * Picks the run's first step for `trigger`, from the state of the subjects in its subject's queue
 * and the queue's pending marks, and says what becomes of each mark.
 */
export async function route(trigger: Trigger, router: RouterContext): Promise<Routed> {
  const asks = await admit(router);
  const routed = await routeTrigger(trigger, router, asks);
  return asks ? withMarks(routed, asks) : routed;
}

/** Routes `trigger` with the queue's admitted marks, `asks`. */
async function routeTrigger(trigger: Trigger, router: RouterContext, asks?: Asks): Promise<Routed> {
  const { subject } = trigger;
  const tracker = router.trackers.of(subject);
  const view = await tracker.read(subject);
  const own = trigger.event === "resume";
  // With marks, a resume of the factory's own is a run for the queue: its marks say what it asks.
  if (own && asks)
    return await waitedIn(
      router,
      subject,
      view,
      ended(`Ignored: nothing to do in ${router.queue ?? ""}.`),
      asks,
    );
  const rejected = own ? undefined : await rejection(trigger, view, tracker, router.appLogin);
  const fromApp = trigger.actor === router.appLogin;
  // Human input, or a human's push, lifts needs-human: from here on, the subject no longer waits.
  if (
    !own &&
    !rejected &&
    (isInputTrigger(trigger) || (isPush(trigger) && !fromApp)) &&
    view.labels.includes(NEEDS_HUMAN)
  ) {
    await tracker.removeLabel(subject, NEEDS_HUMAN);
  }
  const queue = queueOf(subject, view, router.appLogin);
  if (rejected) return await waitedIn(router, subject, view, ended(rejected), asks);
  if (router.queue && router.queue !== queue) {
    const requeued = await waitedIn(
      router,
      subject,
      view,
      { line: `Requeued: ${describeSubject(subject)} waits in ${queue}, not ${router.queue}.` },
      asks,
    );
    return { ...requeued, requeue: queue };
  }
  const members = withAsked(await queueMembers(queue, subject, view, router), asks);
  // The trigger's subject, when the reads missed it, as a PR the App's not opened yet.
  if (!members.some((m) => m.subject.key === subject.key)) members.push({ subject, view });
  const { picked, pending, triggers } = await pickWork(members, router, subject.key, own, asks);
  if (picked) return pending.length ? { ...picked, pending } : picked;
  const routed = triggers ?? ended(`Ignored: nothing to do on ${describeSubject(subject)}.`);
  // A trigger for input that an earlier run answered, as at a task boundary, says so.
  if (!routed.step && !own && isInputTrigger(trigger) && view.open && !unhandled(view).length) {
    return ended(`Ignored: the input on ${describeSubject(subject)} is answered already.`);
  }
  return routed;
}

/**
 * The work of the queue the run waited in, for a trigger that asks for none there: one rejected,
 * or one whose subject waits in another queue. Its run took the place of the run waiting in that
 * queue, so it does the queue's work, from its subjects' state, as that run would have; only the
 * trigger's own input goes unanswered. `line` says what became of the trigger.
 */
async function waitedIn(
  router: RouterContext,
  subject: SubjectRef,
  view: SubjectView,
  routed: Routed,
  asks?: Asks,
): Promise<Routed> {
  if (!router.queue) return routed;
  const queue = router.queue;
  const members = withAsked(
    (await queueMembers(queue, subject, view, router)).filter(
      (m) => queueOf(m.subject, m.view, router.appLogin) === queue,
    ),
    asks,
  );
  const { picked, pending } = await pickWork(members, router, undefined, false, asks);
  if (!picked) return routed;
  return { ...picked, line: `${routed.line} ${picked.line}`, ...(pending.length ? { pending } : {}) };
}

/**
 * The work the queue's `members` ask for: the first whose state asks for a step is the run's
 * (`picked`); the others that do wait for the queue's next run, which this run starts as it ends.
 * `triggers` is what the trigger's subject, `triggerKey`, asks for when it asks for no step; with
 * `own`, the trigger is the factory's own resume on it.
 */
async function pickWork(
  members: { subject: SubjectRef; view: SubjectView }[],
  router: RouterContext,
  triggerKey?: string,
  own = false,
  asks?: Asks,
): Promise<{ picked?: Routed; pending: SubjectRef[]; triggers?: Routed }> {
  let picked: Routed | undefined;
  let triggers: Routed | undefined;
  const pending: SubjectRef[] = [];
  for (const member of members) {
    const theTrigger = member.subject.key === triggerKey;
    const ask = asks?.bySubject.get(member.subject.key);
    // A subject in the queue that waits for a human, or isn't the factory's, asks nothing, unless
    // the trigger, or a human's mark, is about it, as their checks above let through. A hand-off
    // asks for its task on a subject that isn't the factory's yet.
    if (
      !theTrigger &&
      !ask?.human &&
      (member.view.labels.includes(NEEDS_HUMAN) ||
        (!isFactorySubject(member.view, router.appLogin) && !ask?.handOff))
    )
      continue;
    const found = await fromState(
      member.subject,
      member.view,
      router,
      own && theTrigger,
      ask?.handOff,
      ask?.resume,
      members.map((m) => m.subject.key),
    );
    if (found.step && picked) pending.push(member.subject);
    else if (found.step) picked = { ...found, subject: member.subject };
    else if (theTrigger) triggers = found;
  }
  return { ...(picked ? { picked } : {}), pending, ...(triggers ? { triggers } : {}) };
}

/**
 * The subjects in `queue`, in the order their work comes: for a ticket's queue, the ticket, then
 * the open factory PRs from `agent/<key>`, as the ticket's run reads their input at each task
 * boundary; for another factory branch's queue, its open factory PRs; for `pr-<number>`, that PR.
 * `subject` is read once, as `view`, and names the repo.
 */
async function queueMembers(
  queue: string,
  subject: SubjectRef,
  view: SubjectView,
  router: RouterContext,
): Promise<{ subject: SubjectRef; view: SubjectView }[]> {
  const read = async (ref: SubjectRef) =>
    ref.key === subject.key ? view : await router.trackers.of(ref).read(ref);
  const { repo } = subject;
  const pr = /^pr-(\d+)$/.exec(queue)?.[1];
  if (pr !== undefined) {
    const ref = { repo, key: pr };
    return [{ subject: ref, view: await read(ref) }];
  }
  const members: { subject: SubjectRef; view: SubjectView }[] = [];
  const key = ticketOfBranch(queue);
  if (key !== undefined) {
    const ticket = { repo, key };
    // A branch's key may name no ticket, as when the ticket is gone: its PRs are the queue then.
    const ticketView = await read(ticket).catch((error: unknown) => {
      console.error(`Reading ${describeSubject(ticket)} failed:`, error);
      return undefined;
    });
    if (ticketView?.kind === "ticket") members.push({ subject: ticket, view: ticketView });
  }
  for (const pull of await router.gh.pullsFrom(repo, queue)) {
    if (!pull.open || !isFactoryPr(pull, router.appLogin)) continue;
    const ref = { repo, key: String(pull.number) };
    members.push({ subject: ref, view: await read(ref) });
  }
  return members;
}

/**
 * What the subject's state asks for, in this order: a failed try's checklist, which its retry
 * mark keeps, from its first step not done, on a subject in the queue; the task its label shows; on a closed PR, its retro, once and only when something went
 * wrong there; its unanswered input; on a PR, a review when its head moved since the factory's
 * last review, or it has none; on a ticket with `agent` the factory never answered, its plan.
 */
async function fromState(
  subject: SubjectRef,
  view: SubjectView,
  router: RouterContext,
  own: boolean,
  handOff?: Step,
  resume?: Checklist,
  queueKeys: string[] = [],
): Promise<Routed> {
  const where = describeSubject(subject);
  // A mark is a pointer, not authority (F2): its checklist only resumes a task on the queue's subjects.
  const next = resume?.steps[resume.done];
  if (resume && next && isTask(next.task) && queueKeys.includes(next.key)) {
    return {
      line: `Resuming ${next.task} on ${where}, from its checklist.`,
      step: { task: next.task, subject: { repo: subject.repo, key: next.key } },
      resumes: resume,
    };
  }
  // A hand-off's mark names its task, and its instruction (M4), whether its label is on or not.
  if (handOff && (afterCloseOf(handOff.task) ? !view.open : view.open))
    return start(handOff, ", as a hand-off asked");
  // A task's label comes off when the task ends: one still on asks for its task. One the factory
  // put on itself, as a hand-off does, is taken as it is, on a closed subject too; a person's
  // after-close task label on an open PR asks for that task once the PR closes.
  // An after-close task's label asks for nothing while the PR is open, whoever put it on: its
  // gate below needs the PR closed.
  const labelled = (Object.keys(TASKS) as TaskName[]).find(
    (task) =>
      view.labels.includes(labelOf(task)) && (afterCloseOf(task) ? own && !view.open : own || view.open),
  );
  if (labelled) return start({ task: labelled, subject }, ", by its label");
  if (!view.open) {
    if (view.kind !== "pr" || !AFTER_CLOSE) return ended(`Ignored: ${where} is closed.`);
    return afterClose(AFTER_CLOSE, subject, view, router);
  }
  // What a run that stopped at a limit left for its next step starts plan, which gets it (Q300).
  const paused = pausedNote(view);
  if (paused) {
    const step = { task: INPUT_TASK, subject, note: paused.notes };
    return { ...start(step, ", for what the run before it left"), paused };
  }
  if (unhandled(view).length) return start({ task: INPUT_TASK, subject }, ", for its unanswered input");
  if (view.kind === "pr" && isFactorySubject(view, router.appLogin)) {
    const reviewed = view.conversation
      .filter((e) => e.kind === "review" && e.byApp && e.commit)
      .at(-1)?.commit;
    if (!reviewed) return start({ task: "review", subject }, ", which has no review");
    if (view.headOid && reviewed !== view.headOid)
      return start({ task: "review", subject }, ", whose head moved since its review");
  }
  // `agent` a person adds to a ticket starts its plan. On a retro ticket the App added it: the
  // factory waits for a person there.
  if (
    view.kind === "ticket" &&
    view.labels.includes("agent") &&
    !view.labels.includes(RETRO_TICKET) &&
    !view.replies.length
  ) {
    return start({ task: INPUT_TASK, subject }, ", which has agent");
  }
  return ended(`Ignored: nothing to do on ${where}.`);
}

/** A task that looks back on a closed PR runs once per PR, and only when something went wrong there. */
async function afterClose(
  task: TaskName,
  subject: SubjectRef,
  view: SubjectView,
  router: RouterContext,
): Promise<Routed> {
  const where = describeSubject(subject);
  if (ownerOfBranch(view.headRef) === task)
    return ended(`Ignored: ${where} is ${task}'s own PR, which gets no ${task}.`);
  if (hasDone(view, task)) return ended(`Ignored: ${where} has had its ${task}.`);
  const gate = await afterCloseOf(task)?.gate(router.gh, router.trackers, subject);
  if (!gate) return ended(`Ignored: ${where} is closed.`);
  if ("ignored" in gate) return ended(`Ignored: ${gate.ignored}`);
  if (!gate.signals.length) return ended(`Ignored: nothing went wrong on ${where}, so it gets no ${task}.`);
  return start({ task, subject }, ` (${gate.signals.join(", ")})`);
}

const start = (step: Step, why = ""): Routed => ({
  line: `Starting ${step.task} on ${describeSubject(step.subject)}${why}.`,
  step,
});
