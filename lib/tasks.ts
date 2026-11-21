// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says.

export type Group = "work" | "respond" | "review";

export type TaskInfo = {
  /**
   * Whether a newer run replaces the run in progress: new human input for a task that takes it, a
   * new push for review. Input for a task that isn't interruptible waits until its run ends.
   */
  interruptible: boolean;
  /** Whether human input goes to the task's runs. Input on a PR under review starts a comment response. */
  takesInput: boolean;
  /**
   * The tasks that talk and hand off share the respond group; the tasks they hand off to, the work
   * group. Review has a group of its own, so it runs beside a comment response on its PR.
   */
  group: Group;
  /** What the cleanup's reply calls the task's work: "I've finished <work>.", "I couldn't finish <work>." */
  work: string;
  /** The working comment's text, while a run of the task works. */
  working: string;
};

export const TASKS = {
  implement: {
    interruptible: false,
    takesInput: true,
    group: "work",
    work: "implementing this",
    working: "Building…",
  },
  "comment-response": {
    interruptible: true,
    takesInput: true,
    group: "respond",
    work: "answering you",
    working: "Thinking…",
  },
  triage: {
    interruptible: true,
    takesInput: true,
    group: "respond",
    work: "triaging this",
    working: "Thinking…",
  },
  plan: { interruptible: true, takesInput: true, group: "work", work: "planning this", working: "Thinking…" },
  review: {
    interruptible: true,
    takesInput: false,
    group: "review",
    work: "reviewing this",
    working: "Reviewing…",
  },
  smoke: {
    interruptible: false,
    takesInput: true,
    group: "work",
    work: "the smoke test",
    working: "Thinking…",
  },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** What the cleanup's reply calls a task's work; a task without its own words falls back to its name. */
export const workOf = (task: string): string => (isTask(task) ? TASKS[task].work : task);

/** Whether human input goes to a task's runs; a task the table doesn't know takes it. */
export const takesInput = (task: string): boolean => !isTask(task) || TASKS[task].takesInput;

/** The working comment's text; a task without its own says it's thinking. */
export const workingText = (task: string): string => (isTask(task) ? TASKS[task].working : "Thinking…");
