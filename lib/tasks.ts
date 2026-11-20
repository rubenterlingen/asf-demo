// The tasks the router can start. Each runs as .github/workflows/<name>.yml, whose concurrency
// group and cancel-in-progress repeat what this table says.

export type Group = "work" | "respond";

export type TaskInfo = {
  /** Whether new human input restarts the task, instead of waiting for its run to end. */
  interruptible: boolean;
  /** Comment response runs on its own; every other task shares the work group. */
  group: Group;
  /** How the status comment says what the task does, and did: "ASF is <doing>…", "ASF <done>." */
  doing: string;
  done: string;
};

export const TASKS = {
  implement: {
    interruptible: false,
    group: "work",
    doing: "implementing this ticket",
    done: "implemented this ticket",
  },
  "comment-response": { interruptible: true, group: "respond", doing: "replying", done: "replied" },
  plan: { interruptible: true, group: "work", doing: "planning this ticket", done: "planned this ticket" },
  smoke: { interruptible: false, group: "work", doing: "running a smoke test", done: "ran a smoke test" },
} as const satisfies Record<string, TaskInfo>;

export type TaskName = keyof typeof TASKS;

export const isTask = (name: string): name is TaskName => Object.hasOwn(TASKS, name);

/** The status comment's phrases for a task; one without its own falls back to its name. */
export const phrases = (task: string): { doing: string; done: string } =>
  isTask(task) ? TASKS[task] : { doing: `working on ${task}`, done: `finished ${task}` };
