// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says. What a task collects for its agent
// before the agent starts is in lib/prepare.ts.
import type { GitHub } from "./github.ts";
import type { Mark } from "./reply.ts";
import { RETRO_BRANCH, retroGate } from "./retro.ts";
import type { SubjectRef } from "./subject.ts";

export type Group = "work" | "respond" | "review" | "retro";

export type TaskInfo = {
  /**
   * Whether a newer run of the task replaces the run in progress. A run that isn't interruptible
   * finishes first, and the input that comes in meanwhile waits for it.
   */
  interruptible: boolean;
  /**
   * False for a task human input never goes to: review, which a push starts. Its replies answer no
   * input, so they leave the input for a comment response.
   */
  takesInput?: false;
  /** Triage: its reply can hand the input on to a comment response, which its end then starts. */
  handsOff?: true;
  /**
   * The tasks that talk and hand off share the respond group; the tasks they hand off to, the work
   * group. Review and retro have a group of their own each, so they run beside the others.
   */
  group: Group;
  /** What the cleanup's reply calls the task's work: "I've finished <work>.", "I couldn't finish <work>." */
  work: string;
  /** The working comment's text, while a run of the task works. */
  working: string;
  /** How the fallback for a failed run says to try again; by default, a reply. */
  tryAgain?: string;
  /**
   * A task that looks back on a PR after it closed: any PR, whoever closed it, and one run per PR
   * that didn't fail, which the chain guard and needs-human never hold back. `gate` says what went
   * wrong on the PR; when nothing did, the task doesn't start. A failed run tries again up to the
   * chain guard's limit of tries, whatever the PR's chain count. The task works on its own branch,
   * `<branchPrefix><number>`, from the default branch, and a PR from any branch under the prefix
   * gets no run of it.
   */
  afterClose?: { branchPrefix: string; gate: (gh: GitHub, subject: SubjectRef) => Promise<string[]> };
};

export const TASKS = {
  implement: { interruptible: false, group: "work", work: "implementing this", working: "Building…" },
  "comment-response": { interruptible: true, group: "respond", work: "answering you", working: "Thinking…" },
  triage: {
    interruptible: true,
    handsOff: true,
    group: "respond",
    work: "triaging this",
    working: "Thinking…",
  },
  plan: { interruptible: true, group: "work", work: "planning this", working: "Thinking…" },
  review: {
    interruptible: true,
    takesInput: false,
    group: "review",
    work: "reviewing this",
    working: "Reviewing…",
  },
  smoke: { interruptible: false, group: "work", work: "the smoke test", working: "Thinking…" },
  // On a closed PR, where a reply starts nothing: agent:retro tries again.
  retro: {
    interruptible: false,
    takesInput: false,
    group: "retro",
    work: "looking back at this PR",
    working: "Thinking…",
    tryAgain: "Add `agent:retro` to try again.",
    afterClose: { branchPrefix: RETRO_BRANCH, gate: retroGate },
  },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** The task's row; a task the table doesn't know is a plain one that takes input. */
const info = (task: string): Partial<TaskInfo> => (isTask(task) ? TASKS[task] : {});

/** What the cleanup's reply calls a task's work; a task without its own words falls back to its name. */
export const workOf = (task: string): string => info(task).work ?? task;

/** Whether human input goes to a task's runs. */
export const takesInput = (task: string): boolean => info(task).takesInput ?? true;

/** Whether a task's reply can hand its input on to a comment response. */
export const handsOff = (task: string): boolean => info(task).handsOff ?? false;

/** The mark a successful run's replies carry: a task that takes no input answers none. */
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

/** What a run's working comment adds when new input waits for the run to end. */
export const WAITS_LINE = "Then I'll read your new comment.";

/** The working comment's text; a task without its own says it's thinking. */
export const workingText = (task: string): string => info(task).working ?? "Thinking…";
