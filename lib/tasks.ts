// The tasks a run does, one after the other, on one subject. The router picks a run's first task
// from the subject's state (lib/router.ts); a hand-off, or the runner's own rules (lib/runs.ts), the next. Each task is a
// CLI call with its prompt (promptOf), and the run's one list of factory tools,
// whose rules are keyed to the task (lib/tools/tools.ts). What a task collects for its agent before
// the agent starts is in lib/prepare.ts.
import type { GitHub } from "./github.ts";
import { RETRO } from "./labels.ts";
import type { Mark } from "./reply.ts";
import { RETRO_BRANCH, retroGate, type Gate } from "./retro.ts";
import { isWipBranch, ticketOfBranch, ticketQueue, type Kind, type SubjectRef } from "./subject.ts";
import type { Trackers } from "./trackers.ts";

export type TaskInfo = {
  /** What the working comment's checklist calls the task. */
  name: string;
  /**
   * False for a task human input never goes to: review, which a push starts. Its replies answer no
   * input, so they leave the input for plan.
   */
  takesInput?: false;
  /**
   * The prompt asks the agent for a reply, through the factory tools' `reply`: a task that
   * signals completion without one hasn't done its work, and fails, so the fallback's "I've
   * finished …" never hides it. Implement's reply is optional, as the runner posts its PR line, and
   * review's reply is its review, through `submit_review`.
   */
  mustReply?: true;
  /** Its open_pr needs the code review's result: a PR without it is refused, and the task fails. */
  mustReview?: true;
  /**
   * The target's `factory:setup` (lib/setup.ts), once per job, for a task that may change code and
   * run the repo's checks (Q223, Q227): `before`, the runner runs it before the agent; `asked`, the
   * agent runs it with prepare_checkout when it will change code. Without it, never.
   */
  setup?: "before" | "asked";
  /** What the fallback reply calls the task's work: "I've finished <work>.", "I couldn't finish <work>." */
  work: string;
  /** The working comment's line while the task works. */
  working: string;
  /** How the fallback for a failed run says to try again; by default, a reply. */
  tryAgain?: string;
  /**
   * A task that looks back on a PR after it closed: any PR, whoever closed it, and one run per PR
   * that didn't fail, which needs-human never holds back. `gate` says what went wrong on the PR, or
   * why the PR gets no run at all; when nothing did, the task doesn't start. The task works on its
   * own branch, `<branchPrefix><number>`, from the default branch, and a PR from any branch under
   * the prefix gets no run of it.
   */
  afterClose?: {
    branchPrefix: string;
    gate: (gh: GitHub, trackers: Trackers, subject: SubjectRef) => Promise<Gate>;
  };
  /** The prompt shows the subject's conversation (lib/conversation.ts) as `{{CONVERSATION}}`. */
  conversation?: true;
  /**
   * The runner opens the PR the task staged with `open_pr`, or edits the open one's body, once it
   * has pushed new commits; with `reply`, it then posts the task's reply naming the PR.
   */
  pr?: { reply: boolean };
  /** The tasks its `hand_off` may start; none for most. */
  handsOffTo?: readonly string[];
  /** The agent's own time limit, in minutes, inside the run's. */
  minutes: number;
  /** How often the agent may be asked to finish before the task fails. */
  iterations: number;
};

export const TASKS = {
  // Every human input on a ticket or a PR (Q281, Q285): beside a working task too, as a plan of its
  // own (lib/runner.ts), which may write nothing it keeps.
  plan: {
    name: "Plan",
    setup: "asked",
    conversation: true,
    mustReply: true,
    work: "planning this",
    working: "Thinking…",
    handsOffTo: ["implement", "review"],
    minutes: 17,
    iterations: 3,
  },
  implement: {
    name: "Implement",
    setup: "before",
    conversation: true,
    work: "implementing this",
    working: "Building…",
    pr: { reply: true },
    mustReview: true,
    // A full test suite can take minutes: a change that touches many tests runs it more than once.
    minutes: 45,
    iterations: 5,
  },
  review: {
    name: "Review",
    conversation: true,
    takesInput: false,
    work: "reviewing this",
    working: "Reviewing…",
    minutes: 17,
    iterations: 3,
  },
  // On a closed PR, where a reply starts nothing: agent:retro tries again.
  retro: {
    name: "Retro",
    setup: "asked",
    takesInput: false,
    mustReply: true,
    work: "looking back at this PR",
    working: "Looking back…",
    tryAgain: "Add `agent:retro` to try again.",
    afterClose: { branchPrefix: RETRO_BRANCH, gate: retroGate },
    pr: { reply: false },
    minutes: 27,
    iterations: 5,
  },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** The task's row; a task the table doesn't know is a plain one that takes input. */
const info = (task: string): Partial<TaskInfo> => (isTask(task) ? TASKS[task] : {});

/** The models a run has: high for planning, medium for building and reviewing. */
export type Models = { high: string; medium: string };

/** The model a task runs on: plan (beside a task too) and retro think on high, the rest on medium. */
export const modelOf = (models: Models, task: string): string =>
  task === "plan" || task === "retro" ? models.high : models.medium;

/**
 * A plan beside a working task (Q272, Q274): its time, which counts toward the run, never toward a
 * task's restarts, and the tasks it sits beside. Beside any other task, input waits for the boundary.
 */
export const BESIDE = { minutes: 10, beside: ["implement", "review"] as readonly string[] };

/**
 * A task's prompt, under runner/tasks: its own `<task>/prompt.md`; plan's on a PR is `plan/pr.md`,
 * and beside a working task `plan/beside.md`.
 */
export const promptOf = (task: string, kind: "ticket" | "pr", beside = false): string =>
  task === "plan" && beside
    ? "plan/beside.md"
    : task === "plan" && kind === "pr"
      ? "plan/pr.md"
      : `${task}/prompt.md`;

/** What the fallback reply calls a task's work; a task without its own words falls back to its name. */
export const workOf = (task: string): string => info(task).work ?? task;

/** Whether human input goes to a task. */
export const takesInput = (task: string): boolean => info(task).takesInput ?? true;

/** Whether a task's prompt shows the subject's conversation. */
export const showsConversation = (task: string): boolean => info(task).conversation ?? false;

/** Whether a task's prompt asks for a reply, without which it fails. */
export const mustReply = (task: string): boolean => info(task).mustReply ?? false;

/** Whether the task's open_pr needs the code review's result. */
export const mustReview = (task: string): boolean => info(task).mustReview ?? false;

/** Whether the runner runs the target's `factory:setup` before a task; a task the table doesn't know, it doesn't. */
export const runsSetup = (task: string): boolean => info(task).setup === "before";

/** Whether a task may run `factory:setup` with prepare_checkout: one that may change code. */
export const preparesCheckout = (task: string): boolean => info(task).setup !== undefined;

/** The mark a successful task's replies carry: a task that takes no input answers none. */
export const replyMark = (task: string): Mark | null => (takesInput(task) ? null : "answers-no-input");

/** How the fallback for a task's failed run says to try again. */
export const tryAgainOf = (task: string): string => info(task).tryAgain ?? "Reply to try again.";

/** A task's after-close row, for a task that looks back on closed PRs. */
export const afterCloseOf = (task: string): TaskInfo["afterClose"] => info(task).afterClose;

/** The task whose own branches `branch` is one of: any branch under its prefix. */
export const ownerOfBranch = (branch: string | undefined): TaskName | undefined =>
  (Object.keys(TASKS) as TaskName[]).find((task) => {
    const prefix = afterCloseOf(task)?.branchPrefix;
    return prefix !== undefined && branch?.startsWith(prefix) === true;
  });

/**
 * A branch the factory makes for its work: `agent/<key>` for a ticket's, or a task's own, as a
 * retro's; never a `-wip` one.
 */
export const isFactoryBranch = (branch: string | undefined): boolean =>
  !isWipBranch(branch) && (ticketOfBranch(branch) !== undefined || ownerOfBranch(branch) !== undefined);

/**
 * Whether a PR is the factory's own (Q283), which its runs push to: the App opened it, from a
 * factory branch. The App opens PRs only from the branch of a run on a ticket it works on, so a
 * person's PR is never the factory's, whatever its branch, as `agent/fix-typo` or `agent/7`.
 */
export const isFactoryPr = (pr: { author?: string; headRef?: string }, appLogin: string): boolean =>
  pr.author === appLogin && isFactoryBranch(pr.headRef);

/**
 * The queue a subject's runs wait in, one at work at a time (Q304): a ticket's, `agent/<key>`,
 * which its factory PRs share, as their head is `agent/<key>`; a retro's PR, from
 * `agent/retro-<number>`, its own head, as no ticket's key is `retro-<number>`; any other PR
 * `pr-<number>`. A run for the queue routes for each subject in it (lib/router.ts). The callers'
 * workflows build the same key from the trigger (.github/workflows/factory-events.yml), which a
 * run in the wrong one corrects.
 */
export const queueOf = (
  subject: SubjectRef,
  view: { kind: Kind; author?: string; headRef?: string | undefined },
  appLogin: string,
): string =>
  view.kind === "ticket"
    ? ticketQueue(subject.key)
    : isFactoryPr(view, appLogin) && view.headRef
      ? view.headRef
      : `pr-${subject.key}`;

/** How the runner delivers a task's PR, for a task whose commits go in one. */
export const prOf = (task: string): TaskInfo["pr"] => info(task).pr;

/** The working comment's line while a task works; a task without its own says it's thinking. */
export const workingText = (task: string): string => info(task).working ?? "Thinking…";

/**
 * The task label, which shows people the task at work on a subject, and which a person adds to
 * start it. A hand-off to a task on another subject puts it there, for that subject's run.
 */
export const labelOf = (task: string): string => (task === "retro" ? RETRO : `agent:${task}`);

/** The task labels, as they show the task at work. */
export const TASK_LABELS = Object.keys(TASKS).map(labelOf);

/** The tasks a task's `hand_off` may start; none for most. */
export const handsOffToOf = (task: string): readonly string[] => info(task).handsOffTo ?? [];

/** What the checklist calls a task; a task the table doesn't know by its own name. */
export const nameOf = (task: string): string => info(task).name ?? task;

/** A task's agent limit, in minutes, and how often the agent may be asked to finish. */
export const limitsOf = (task: string): { minutes: number; iterations: number } => ({
  minutes: info(task).minutes ?? 12,
  iterations: info(task).iterations ?? 3,
});
