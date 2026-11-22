// What a task collects for its agent before the agent starts, beside the workspace. Begin runs a
// task's preparation after the working comment; run.ts passes the prompt arguments it keeps in the
// run's state on to the prompt, and the agent gets its secrets as environment variables. Apart from
// lib/tasks.ts, as the router and the webhook receiver have no use for it.
import type { Run } from "./base.ts";
import { readState } from "./base.ts";
import { writeFile } from "node:fs/promises";
import { exportSecret, mintToken } from "./env.ts";
import type { Asf, GitHub } from "./github.ts";
import { prepareRetro } from "./retro-inputs.ts";
import type { SubjectRef } from "./subject.ts";
import type { TaskName } from "./tasks.ts";

export type PrepareContext = {
  gh: GitHub;
  asf: Asf;
  subject: SubjectRef;
  /** A folder of the run's own, for what the agent reads. */
  dir: string;
  /** A token for `repo` (owner/name) with only `permissions`. */
  mint: (repo: string, permissions: Record<string, "read" | "write">) => Promise<string>;
};

export type Preparation = (
  context: PrepareContext,
) => Promise<{ promptArgs: Record<string, string>; secrets: Record<string, string> }>;

const PREPARATIONS: Partial<Record<TaskName, Preparation>> = { retro: prepareRetro };

/** Runs the task's preparation, if it has one, once begin() has written the run's state. */
export async function prepareRun(
  run: Run,
  context: Omit<PrepareContext, "mint" | "subject">,
  stateFile: string,
): Promise<void> {
  const preparation = PREPARATIONS[run.task as TaskName];
  const state = await readState(stateFile);
  if (!preparation || !state) return;
  const { promptArgs, secrets } = await preparation({ ...context, subject: run.subject, mint: mintToken });
  await writeFile(stateFile, JSON.stringify({ ...state, promptArgs }));
  for (const [name, value] of Object.entries(secrets)) await exportSecret(name, value);
}
