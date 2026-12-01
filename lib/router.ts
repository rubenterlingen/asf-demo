// The router: the routing step at the start of each run. It takes the event the run started on
// and picks the run's first task, or says why the run does nothing. Runs on one subject never
// overlap: wherever the factory runs, one run per subject is at work at a time, and the next
// waits for it, so the router reads the subject as it stands and needs no lock.
import { isInputEvent, type Event } from "./event.ts";
import type { GitHub } from "./github.ts";
import { changesSince } from "./input.ts";
import { NEEDS_HUMAN } from "./labels.ts";
import { handledBefore, hasDone, workingComments, type WorkingComment } from "./reply.ts";
import { ROUTES } from "./routes.ts";
import type { Step } from "./runs.ts";
import { describeSubject, isKey, repoPath, type SubjectRef } from "./subject.ts";
import { afterCloseOf, isTask, labelOf, ownerOfBranch, TASKS, type TaskName } from "./tasks.ts";
import type { SubjectView, TicketTracker } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";

export type RouterContext = {
  /** The App's client for the event's target repo: the git host. */
  gh: GitHub;
  /** The target repo's ticket trackers: the router reads a subject from its own, and writes it through it. */
  trackers: Trackers;
  appLogin: string;
  /**
   * Whether a run of the factory is at work on a subject, as its host shows it (lib/base.ts Host):
   * never a marker on the subject. None knows of no run at work.
   */
  activeRun?: (subject: SubjectRef) => Promise<boolean>;
};

/**
 * What routing decided, as a line for the log: the run's first step, or none. A resume also says
 * which working comment of an earlier try it carries on from.
 */
export type Routed = { line: string; step?: Step; resumes?: WorkingComment };

const ended = (line: string): Routed => ({ line });

/** The input on a subject no reply has handled yet. */
const unhandled = (view: SubjectView) => changesSince(handledBefore(view), view.snapshot);

/** The task human input on a subject of `kind` goes to. */
const inputTask = (view: SubjectView): TaskName => (view.kind === "ticket" ? "plan" : "comment-response");

/** Picks the run's first step for `event`, reading its subject as it stands. */
export async function route(event: Event, router: RouterContext): Promise<Routed> {
  const { subject } = event;
  const where = describeSubject(subject);
  const tracker = router.trackers.of(subject);
  const view = await tracker.read(subject);
  if (event.event === "resume") return resumeOn(subject, view);

  const rejected = await rejection(event, view, tracker, router.appLogin);
  if (rejected) return ended(rejected);

  const input = isInputEvent(event);
  const fromApp = event.actor === router.appLogin;
  // Human input, or a human's push, lifts needs-human: from here on, the subject no longer waits.
  if ((input || (isPush(event) && !fromApp)) && view.labels.includes(NEEDS_HUMAN)) {
    await tracker.removeLabel(subject, NEEDS_HUMAN);
  }

  const routed = ROUTES.find((r) => matches(r.when, event, view, input, fromApp))?.task;
  // A task that looks back on a closed PR runs once per PR, and only when something went wrong
  // there: needs-human never holds it back.
  const afterClose = routed && afterCloseOf(routed);
  if (routed && afterClose) {
    if (hasDone(view, routed)) return ended(`Ignored: ${where} has had its ${routed}.`);
    const gate = await afterClose.gate(router.gh, router.trackers, subject);
    if ("ignored" in gate) return ended(`Ignored: ${gate.ignored}`);
    if (!gate.signals.length)
      return ended(`Ignored: nothing went wrong on ${where}, so it gets no ${routed}.`);
    return start({ task: routed, subject }, ` (${gate.signals.join(", ")})`);
  }
  const waiting = await ticketAtWork(view, subject, router);
  if (waiting) {
    // Seen: the ticket's run reads this PR at its next task boundary, and answers there.
    if (input && event.commentId !== null && event.event !== "pull_request_review") {
      await router.gh.reactSeen(subject.repo, event.commentId, event.event === "pull_request_review_comment");
    }
    return ended(`Ignored: ${where}'s ticket ${waiting} has a run at work, which answers this PR's input.`);
  }

  // Input an earlier run answered, as at a task boundary, needs no run of its own.
  const open = unhandled(view);
  if (routed && input && !open.length) return ended(`Ignored: the input on ${where} is answered already.`);
  if (routed) return start({ task: routed, subject });
  // A run that waited behind another can be dropped for a newer one: the input it came for is
  // still there, unanswered, and goes where input goes.
  if (open.length) return start({ task: inputTask(view), subject }, ", for its unanswered input");
  return ended(`Ignored: no route for ${event.event} ${event.action ?? ""} on ${where}.`);
}

const start = (step: Step, why = ""): Routed => ({
  line: `Starting ${step.task} on ${describeSubject(step.subject)}${why}.`,
  step,
});

/**
 * Where a run the factory started itself begins: at the first step of a failed try's checklist
 * that isn't done, in its working comment; else at the task its label shows, as a hand-off from
 * another subject's run puts it on; else at the subject's unanswered input.
 */
function resumeOn(subject: SubjectRef, view: SubjectView): Routed {
  const where = describeSubject(subject);
  const comment = workingComments(view)
    .filter((c) => c.checklist && c.checklist.done < c.checklist.steps.length)
    .at(-1);
  const next = comment?.checklist?.steps[comment.checklist.done];
  if (comment && next && isTask(next.task)) {
    return {
      line: `Resuming ${next.task} on ${where}, from its checklist.`,
      step: { task: next.task, subject: { repo: subject.repo, key: next.key } },
      resumes: comment,
    };
  }
  const labelled = (Object.keys(TASKS) as TaskName[]).find((task) => view.labels.includes(labelOf(task)));
  if (labelled) return start({ task: labelled, subject }, `, by its label`);
  if (view.open && unhandled(view).length)
    return start({ task: inputTask(view), subject }, ", for its unanswered input");
  return ended(`Ignored: nothing to resume on ${where}.`);
}

/**
 * The ticket of a PR from `agent/<key>`, by its key, when a run is at work on it, as the host shows
 * it (Q204, Q225), working or listening after its tasks: runs on two subjects can overlap, so that
 * run reads this PR instead.
 */
async function ticketAtWork(
  view: SubjectView,
  subject: SubjectRef,
  router: RouterContext,
): Promise<string | undefined> {
  const key = /^agent\/(.+)$/.exec(view.headRef ?? "")?.[1];
  if (view.kind !== "pr" || !key || !isKey(key) || key === subject.key || !router.activeRun) return undefined;
  const ticket = { repo: subject.repo, key };
  try {
    return (await router.activeRun(ticket)) ? key : undefined;
  } catch (error) {
    console.error(
      `Whether ${describeSubject(ticket)} has a run at work is unknown, so this run goes on:`,
      error,
    );
    return undefined;
  }
}

const isPush = (event: Event): boolean => event.event === "pull_request" && event.action === "synchronize";

/** Why the factory ignores the event, or undefined when it takes it on. */
async function rejection(
  event: Event,
  view: SubjectView,
  tracker: TicketTracker,
  appLogin: string,
): Promise<string | undefined> {
  const where = describeSubject(event.subject);
  const afterClose = afterCloseTask(event, view);
  if (!view.open && !afterClose) return `Ignored: ${where} is closed.`;
  if (view.fromFork) return `Ignored: ${where} is a PR from a fork.`;
  const fromApp = event.actor === appLogin;
  // Any closed PR, factory PR or not, whoever closed it; the task's label is a director's.
  if (afterClose) {
    if (ownerOfBranch(view.headRef) === afterClose) {
      return `Ignored: ${where} is ${afterClose}'s own PR, which gets no ${afterClose}.`;
    }
    if (event.action === "labeled" && !fromApp && !(await tracker.mayDirect(event.subject, event.actor))) {
      return `Ignored: ${event.actor} doesn't direct the factory on ${repoPath(event.subject.repo)}.`;
    }
    return undefined;
  }
  const input = isInputEvent(event);
  // A person's PR without `agent` gets nothing, unless its input mentions the factory.
  if (!isFactorySubject(view) && !(input && !fromApp && view.kind === "pr" && mentions(view, appLogin))) {
    return `Ignored: ${where} isn't a factory ticket or PR.`;
  }
  if (input && fromApp) return `Ignored: the App's own ${event.event} on ${where}.`;
  if (!fromApp && !(await tracker.mayDirect(event.subject, event.actor))) {
    return `Ignored: ${event.actor} doesn't direct the factory on ${repoPath(event.subject.repo)}.`;
  }
  // A human's edit to the App's own comment isn't input: the App's words stay the App's.
  if (input && event.action === "edited" && event.commentId !== null) {
    const inputs =
      event.event === "pull_request_review_comment" ? view.snapshot.reviewComments : view.snapshot.comments;
    if (!inputs.some((i) => i.id === String(event.commentId))) {
      return `Ignored: comment ${String(event.commentId)} on ${where} isn't human input.`;
    }
  }
  if (fromApp && !input && view.labels.includes(NEEDS_HUMAN)) {
    return `Ignored: ${where} waits for a human (${NEEDS_HUMAN}).`;
  }
  return undefined;
}

/**
 * A ticket with an `agent` or `agent:` label; a PR with `agent`, or from an `agent/<key>` branch
 * or a task's own.
 */
const isFactorySubject = (view: SubjectView): boolean =>
  view.kind === "ticket"
    ? view.labels.some((label) => label === "agent" || label.startsWith("agent:"))
    : view.labels.includes("agent") ||
      isKey(/^agent\/(.+)$/.exec(view.headRef ?? "")?.[1] ?? "") ||
      ownerOfBranch(view.headRef) !== undefined;

/**
 * Whether human input no reply has handled yet mentions the factory, as `@<the App's slug>`: on a
 * person's PR without `agent`, that is how they ask it in.
 */
function mentions(view: SubjectView, appLogin: string): boolean {
  const slug = appLogin.replace(/\[bot\]$/, "");
  const mention = new RegExp(`(^|[^\\w-])@${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
  const since = handledBefore(view) ?? -Infinity;
  return view.conversation.some(
    (entry) =>
      !entry.byApp &&
      entry.mayDirect &&
      !entry.kind.endsWith("body") &&
      Date.parse(entry.createdAt) >= since &&
      mention.test(entry.body),
  );
}

/** The task that looks back on the closed PR the event is about. */
function afterCloseTask(event: Event, view: SubjectView): TaskName | undefined {
  // The after-close routes ask for no input and no person, so neither flag changes what matches.
  const task = ROUTES.find((r) => matches(r.when, event, view, false, false))?.task;
  return task && afterCloseOf(task) ? task : undefined;
}

function matches(
  when: (typeof ROUTES)[number]["when"],
  event: Event,
  view: SubjectView,
  input: boolean,
  fromApp: boolean,
): boolean {
  return (
    (when.event === undefined || when.event === event.event) &&
    (when.action === undefined || when.action === event.action) &&
    (when.label === undefined || when.label === event.label) &&
    (when.kind === undefined || when.kind === view.kind) &&
    (when.open === undefined || when.open === view.open) &&
    (when.hasLabel === undefined || view.labels.includes(when.hasLabel)) &&
    !when.lacksLabels?.some((label) => view.labels.includes(label)) &&
    (when.input === undefined || input) &&
    (when.human === undefined || !fromApp)
  );
}
