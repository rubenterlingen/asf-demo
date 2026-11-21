// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says.

export type Group = "work" | "respond";

export type TaskInfo = {
  /** Whether new human input restarts the task, instead of waiting for its run to end. */
  interruptible: boolean;
  /** The tasks that talk and hand off share the respond group; the tasks they hand off to, the work group. */
  group: Group;
  /** What the cleanup's reply calls the task's work: "I've finished <work>.", "I couldn't finish <work>." */
  work: string;
};

export const TASKS = {
  implement: { interruptible: false, group: "work", work: "implementing this" },
  "comment-response": { interruptible: true, group: "respond", work: "answering you" },
  triage: { interruptible: true, group: "respond", work: "triaging this" },
  plan: { interruptible: true, group: "work", work: "planning this" },
  smoke: { interruptible: false, group: "work", work: "the smoke test" },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** What the cleanup's reply calls a task's work; a task without its own words falls back to its name. */
export const workOf = (task: string): string => (isTask(task) ? TASKS[task].work : task);

/** The working comment's text: implement builds, every other task thinks. */
export const workingText = (task: string): string => (task === "implement" ? "Building…" : "Thinking…");
