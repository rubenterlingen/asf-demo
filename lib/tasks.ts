// The tasks a run does, one after the other, on one subject. The router picks a run's first task
// (lib/routes.ts); a hand-off, or the runner's own rules (lib/runs.ts), the next. Each task is a
// fresh CLI call with its prompt, runner/tasks/<task>/prompt.md, and its own factory tools. What a
// task collects for its agent before the agent starts is in lib/prepare.ts.
import type { GitHub } from "./github.ts";
import { RETRO } from "./labels.ts";
import type { Mark } from "./reply.ts";
import { RETRO_BRANCH, retroGate, type Gate } from "./retro.ts";
import type { SubjectRef } from "./subject.ts";
import type { ToolName } from "./tools/scope.ts";
import type { Trackers } from "./trackers.ts";

export type TaskInfo = {
  /** What the working comment's checklist calls the task. */
  name: string;
  /**
   * False for a task human input never goes to: review, which a push starts. Its replies answer no
   * input, so they leave the input for a comment response.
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
  /** The runner runs the target's `factory:setup` (lib/setup.ts) first, as the task may change code and run the repo's checks. */
  setup?: true;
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
  /**
   * The factory tools its agent may call (lib/tools/): the server offers no other, and refuses any
   * other by name. What isn't here, the task can't do.
   */
  tools: readonly ToolName[];
  /** The tasks its `hand_off` may start; none for most. */
  handsOffTo?: readonly string[];
  /** The agent's own time limit, in minutes, inside the run's. */
  minutes: number;
  /** How often the agent may be asked to finish before the task fails. */
  iterations: number;
};

/** The reads every task's agent gets, beside its writes. */
const READ_TOOLS = ["read_conversation", "find_tickets", "read_checks"] as const;

export const TASKS = {
  plan: {
    name: "Plan",
    conversation: true,
    mustReply: true,
    work: "planning this",
    working: "Thinking…",
    tools: [...READ_TOOLS, "reply", "write_plan", "hand_off", "set_labels", "file_ticket", "link_ticket"],
    handsOffTo: ["implement"],
    minutes: 17,
    iterations: 3,
  },
  implement: {
    name: "Implement",
    setup: true,
    conversation: true,
    work: "implementing this",
    working: "Building…",
    pr: { reply: true },
    mustReview: true,
    tools: [...READ_TOOLS, "open_pr", "reply", "update_working_comment"],
    minutes: 27,
    iterations: 5,
  },
  review: {
    name: "Review",
    conversation: true,
    takesInput: false,
    work: "reviewing this",
    working: "Reviewing…",
    tools: [...READ_TOOLS, "submit_review"],
    minutes: 17,
    iterations: 3,
  },
  "comment-response": {
    name: "Comment response",
    setup: true,
    conversation: true,
    mustReply: true,
    work: "answering you",
    working: "Thinking…",
    tools: [...READ_TOOLS, "reply", "hand_off"],
    handsOffTo: ["plan", "implement", "review"],
    minutes: 12,
    iterations: 3,
  },
  // On a closed PR, where a reply starts nothing: agent:retro tries again.
  retro: {
    name: "Retro",
    setup: true,
    takesInput: false,
    mustReply: true,
    work: "looking back at this PR",
    working: "Looking back…",
    tryAgain: "Add `agent:retro` to try again.",
    afterClose: { branchPrefix: RETRO_BRANCH, gate: retroGate },
    pr: { reply: false },
    tools: [...READ_TOOLS, "file_retro_ticket", "open_pr", "reply", "read_run_log"],
    minutes: 27,
    iterations: 5,
  },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** The task's row; a task the table doesn't know is a plain one that takes input. */
const info = (task: string): Partial<TaskInfo> => (isTask(task) ? TASKS[task] : {});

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
export const runsSetup = (task: string): boolean => info(task).setup ?? false;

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

/** How the runner delivers a task's PR, for a task whose commits go in one. */
export const prOf = (task: string): TaskInfo["pr"] => info(task).pr;

/** The working comment's line while a task works; a task without its own says it's thinking. */
export const workingText = (task: string): string => info(task).working ?? "Thinking…";

/** The factory tools a task's agent may call; a task the table doesn't know gets none. */
export const toolsOf = (task: string): readonly ToolName[] => info(task).tools ?? [];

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
