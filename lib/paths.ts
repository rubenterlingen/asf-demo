// Files that pass state between the steps of one ASF run.
import { join, resolve } from "node:path";

const temp = process.env.RUNNER_TEMP ?? "/tmp";

/** The Sandcastle log, uploaded as an artifact at the end of the job. */
export const LOG_FILE = resolve(import.meta.dirname, "..", ".sandcastle/logs/run.log");

/** How run.ts ended. Missing when the job stopped before run.ts finished. */
export const RESULT_FILE = join(temp, "asf-result");
export type Result = "success" | "failed" | "cancelled";

/** What start.ts hands to finish.ts. */
export const STATE_FILE = join(temp, "asf-state.json");
export type State = {
  statusCommentId: number;
  /** Node IDs of the human input this run picked up: they get 🚀 when it succeeds. */
  handled: string[];
};
