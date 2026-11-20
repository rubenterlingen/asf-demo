// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says.

export type Group = "work" | "respond";

export type TaskInfo = {
  /** Whether new human input restarts the task, instead of waiting for its run to end. */
  interruptible: boolean;
  /** Comment response runs on its own; every other task shares the work group. */
  group: Group;
};

export const TASKS = {
  implement: { interruptible: false, group: "work" },
  "comment-response": { interruptible: true, group: "respond" },
  plan: { interruptible: true, group: "work" },
  smoke: { interruptible: false, group: "work" },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);
