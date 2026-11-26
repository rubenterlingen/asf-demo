// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says. What a task collects for its agent
// before the agent starts is in lib/prepare.ts.
import type { GitHub, Permissions } from "./github.ts";
import { INPUT_PENDING, RETRO } from "./labels.ts";
import type { Mark } from "./reply.ts";
import { RETRO_BRANCH, retroGate, type Gate } from "./retro.ts";
import type { SubjectRef } from "./subject.ts";
import type { ToolName } from "./tools/scope.ts";
import type { Trackers } from "./trackers.ts";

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
   * The prompt asks the agent for a reply, through the ASF tools or in its outbox: a run that
   * signals completion without one hasn't done its work, and fails, so the cleanup's "I've
   * finished …" never hides it. Implement's reply is optional, as End posts its PR line, and
   * review posts its own review.
   */
  mustReply?: true;
  /**
   * End posts the agent's outbox (lib/outbox.ts), for a task whose prompt still writes one; a task
   * without it writes through the ASF tools alone, and End reads no outbox of its.
   */
  outbox?: true;
  /** A PR it writes needs the code review's result in `.asf/review.md`; without it the run fails. */
  mustReview?: true;
  /** Begin runs the target's `asf:setup` (lib/setup.ts) first, as the task may change code and run the repo's checks. */
  setup?: true;
  /**
   * Triage: its `hand_off` starts no task while one of these is on the subject, as one put on
   * since the run began is a task that started meanwhile, and goes on.
   */
  labelsUnless?: readonly string[];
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
   * wrong on the PR, or why the PR gets no run at all; when nothing did, the task doesn't start. A
   * failed run tries again up to the chain guard's limit of tries, whatever the PR's chain count.
   * The task works on its own branch, `<branchPrefix><number>`, from the default branch, and a PR
   * from any branch under the prefix gets no run of it.
   */
  afterClose?: {
    branchPrefix: string;
    gate: (gh: GitHub, trackers: Trackers, subject: SubjectRef) => Promise<Gate>;
  };
  /** The prompt shows the subject's conversation (lib/conversation.ts) as `{{CONVERSATION}}`. */
  conversation?: true;
  /**
   * False for a task that checks the factory itself, as the canary's daily smoke run: its runs
   * don't count for the chain guard, and neither the guard nor needs-human holds them back. A
   * failed run tries again up to the guard's limit of tries.
   */
  chainGuard?: false;
  /**
   * The token the agent's `gh` gets as GH_TOKEN, for a task whose prompt still calls `gh`: only
   * these permissions on the target repo. A task without it talks to the outside world through
   * the ASF tools alone. Whatever the task, the agent's git credential only reads the repo, and
   * Begin and End keep the App's full token: End pushes the run's branch, and posts the agent's
   * outbox (lib/outbox.ts).
   */
  gh?: Permissions;
  /**
   * End opens the run's PR from the agent's `.asf/pr.md`, or edits the open one's body, once it
   * has pushed new commits; with `reply`, it then posts the run's reply naming the PR.
   */
  pr?: { reply: boolean };
  /**
   * The ASF tools its agent may call (lib/tools/): the server offers no other, and refuses any
   * other by name. What isn't here, the task can't do.
   */
  tools: readonly ToolName[];
  /** The label that starts the task: `hand_off` puts it on, and takes the run's own off. */
  label?: string;
  /** The tasks its `hand_off` may start. */
  handsOffTo?: readonly string[];
};

/** The `gh` token for a task that reads the repo's files and PRs: End posts and pushes for it, and the prompt holds what it needs of the ticket tracker. */
const READS: Permissions = { contents: "read", pull_requests: "read" };

/** The reads every task's agent gets, beside its writes. */
const READ_TOOLS = ["read_conversation", "find_tickets", "read_checks"] as const;

export const TASKS = {
  implement: {
    outbox: true,
    setup: true,
    interruptible: false,
    conversation: true,
    group: "work",
    work: "implementing this",
    working: "Building…",
    gh: READS,
    pr: { reply: true },
    mustReview: true,
    label: "agent:implement",
    tools: [...READ_TOOLS, "open_pr", "reply", "update_working_comment"],
  },
  "comment-response": {
    outbox: true,
    setup: true,
    interruptible: true,
    conversation: true,
    group: "respond",
    mustReply: true,
    work: "answering you",
    working: "Thinking…",
    gh: READS,
    label: INPUT_PENDING,
    tools: [...READ_TOOLS, "reply", "write_plan", "hand_off", "file_ticket"],
    handsOffTo: ["plan", "implement", "review"],
  },
  triage: {
    interruptible: true,
    conversation: true,
    handsOff: true,
    labelsUnless: ["agent:plan", "agent:implement"],
    group: "respond",
    mustReply: true,
    work: "triaging this",
    working: "Thinking…",
    tools: [...READ_TOOLS, "reply", "hand_off", "set_labels", "update_working_comment"],
    handsOffTo: ["plan", "implement", "review", "comment-response"],
  },
  plan: {
    outbox: true,
    interruptible: true,
    conversation: true,
    group: "work",
    mustReply: true,
    work: "planning this",
    working: "Thinking…",
    label: "agent:plan",
    tools: [...READ_TOOLS, "reply", "write_plan", "hand_off", "set_labels", "file_ticket", "link_ticket"],
    handsOffTo: ["implement"],
  },
  review: {
    outbox: true,
    interruptible: true,
    conversation: true,
    takesInput: false,
    group: "review",
    work: "reviewing this",
    working: "Reviewing…",
    gh: { pull_requests: "write", contents: "read" },
    label: "agent:review",
    tools: [...READ_TOOLS, "submit_review"],
  },
  smoke: {
    outbox: true,
    interruptible: false,
    group: "work",
    mustReply: true,
    work: "the smoke test",
    working: "Thinking…",
    chainGuard: false,
    gh: { metadata: "read" },
    label: "agent:smoke",
    tools: ["find_tickets", "reply"],
  },
  // On a closed PR, where a reply starts nothing: agent:retro tries again.
  retro: {
    outbox: true,
    setup: true,
    interruptible: false,
    takesInput: false,
    group: "retro",
    mustReply: true,
    work: "looking back at this PR",
    working: "Thinking…",
    tryAgain: "Add `agent:retro` to try again.",
    afterClose: { branchPrefix: RETRO_BRANCH, gate: retroGate },
    pr: { reply: false },
    label: RETRO,
    tools: [...READ_TOOLS, "file_retro_ticket", "open_pr", "reply", "read_run_log"],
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

/** Whether a task's prompt shows the subject's conversation. */
export const showsConversation = (task: string): boolean => info(task).conversation ?? false;

/** Whether a task's reply can hand its input on to a comment response. */
export const handsOff = (task: string): boolean => info(task).handsOff ?? false;

/** The labels whose presence makes a task's `hand_off` start nothing; none for most tasks. */
export const labelsUnlessOf = (task: string): readonly string[] => info(task).labelsUnless ?? [];

/** Whether a task's prompt asks for a reply in the outbox, without which its run fails. */
export const mustReply = (task: string): boolean => info(task).mustReply ?? false;

/** Whether a PR the task writes needs the code review's result in the outbox. */
export const mustReview = (task: string): boolean => info(task).mustReview ?? false;

/** Whether Begin runs the target's `asf:setup` for a task; a task the table doesn't know, it doesn't. */
export const runsSetup = (task: string): boolean => info(task).setup ?? false;

/** Whether End posts a task's outbox; a task the table doesn't know has none. */
export const postsOutbox = (task: string): boolean => info(task).outbox ?? false;

/** The mark a successful run's replies carry: a task that takes no input answers none. */
export const replyMark = (task: string): Mark | null => (takesInput(task) ? null : "answers-no-input");

/** How the fallback for a task's failed run says to try again. */
export const tryAgainOf = (task: string): string => info(task).tryAgain ?? "Reply to try again.";

/** A task's after-close row, for a task that looks back on closed PRs. */
export const afterCloseOf = (task: string): TaskInfo["afterClose"] => info(task).afterClose;

/** Whether the chain guard counts a task's runs and holds them back; a task the table doesn't know, it does. */
export const guarded = (task: string | null): boolean =>
  task === null ? true : (info(task).chainGuard ?? true);

/** The task whose own branches `branch` is one of: any branch under its prefix. */
export const ownerOfBranch = (branch: string | undefined): TaskName | undefined =>
  (Object.keys(TASKS) as TaskName[]).find((task) => {
    const prefix = afterCloseOf(task)?.branchPrefix;
    return prefix !== undefined && branch?.startsWith(prefix) === true;
  });

/** The permissions of the agent's `gh` token; none for a task without `gh`, or one the table doesn't know. */
export const ghPermissionsOf = (task: string): Permissions | undefined => info(task).gh;

/** How End delivers a task's PR, for a task whose commits go in one. */
export const prOf = (task: string): TaskInfo["pr"] => info(task).pr;

/** The working comment's text; a task without its own says it's thinking. */
export const workingText = (task: string): string => info(task).working ?? "Thinking…";

/** The ASF tools a task's agent may call; a task the table doesn't know gets none. */
export const toolsOf = (task: string): readonly ToolName[] => info(task).tools ?? [];

/** The label that starts a task, which a hand-off to it puts on; none for triage, which `agent` starts. */
export const labelOf = (task: string): string | undefined => info(task).label;

/** The tasks a task's `hand_off` may start; none for most. */
export const handsOffToOf = (task: string): readonly string[] => info(task).handsOffTo ?? [];
