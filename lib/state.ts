// A run's state, as its job's steps hand it to each other through a file on the runner: what the
// run is, what it did, what it does next and how it ended (lib/base.ts, lib/runner.ts).
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { PendingMark } from "./pending.ts";
import type { Checklist } from "./reply.ts";
import type { RouterContext } from "./router.ts";
import { attemptName, type DoneStep, type Step } from "./runs.ts";
import type { Kind, SubjectRef } from "./subject.ts";
import type { TaskName } from "./tasks.ts";

export type Run = {
  /** The subject the run is on: where its working comment is, and its concurrency. */
  subject: SubjectRef;
  /** The run on its host, and which attempt of it this is: a re-run is a run of its own. */
  runId: number;
  attempt: number;
  /** Which try this run is: 1, or more when a failed try started it. */
  try: number;
};

/** The run attempt's name, as its tags carry it. */
export const runName = (run: Run): string => attemptName({ id: run.runId, attempt: run.attempt });

/** How a task's agent ended: `timeout` when it ran out of its own time, `cancelled` when the job was. */
export type Result = "success" | "failed" | "timeout" | "cancelled";

/** How the run ended, for its end step; none while it works, or when it stopped without saying. */
export type RunEnd =
  | { kind: "done" }
  | { kind: "stopped" }
  | { kind: "limit"; why: string }
  | { kind: "failed"; result: Result; why?: string };

/** What the run's steps hand each other, through a file on the runner. */
export type RunState = {
  kind: Kind;
  /** The branch of the run's checkout: the only one the run pushes. */
  branch: string;
  /** When the run began, in ms: its time limit counts from here. */
  startedAt: number;
  /**
   * Which try the run is, when that isn't the one it was started as: a run that takes over a
   * working comment does that comment's pending try (`WorkingComment.tries`).
   */
  tries?: number;
  /** The run's working comment on its subject; none when posting it failed. */
  workingComment?: number;
  /** The steps done, the one at work last when the run isn't over. */
  checklist: Checklist;
  /** What the steps done did, beside the checklist. */
  done: DoneStep[];
  /** The step at work, or the next one; none once the run is over. */
  current?: Step;
  /** Whether the target's `factory:setup` ran. */
  setupRan?: boolean;
  /** The retro tickets the run filed so far. */
  retroTickets: number;
  /**
   * The other subjects whose runs this run starts: a hand-off to a task there, with its
   * instruction, or work the routing step found in the queue beside the run's first step. Each
   * gets a pending mark, and its queue a run, at settle (Q267) or at the end; one comes off once
   * its mark is written.
   */
  starts: Start[];
  /** The queue the run waited in; none where its caller named none. */
  queue?: string;
  /** The pending marks whose work the run does (lib/router.ts): deleted once it's done or handed on. */
  marks?: PendingMark[];
  /** Where in `done` new input last woke the run as it listened: its repeat limits count from there. */
  woke?: number;
  end?: RunEnd;
};

export async function readState(stateFile: string): Promise<RunState | undefined> {
  return existsSync(stateFile) ? (JSON.parse(await readFile(stateFile, "utf8")) as RunState) : undefined;
}

/** Writes the state whole or not at all: a reader never sees a file half written. */
export async function writeState(stateFile: string, state: RunState): Promise<void> {
  const temp = `${stateFile}.tmp`;
  await writeFile(temp, JSON.stringify(state));
  await rename(temp, stateFile);
}

/** A run that a run starts on another subject: a hand-off's task and instruction there, or none. */
export type Start = SubjectRef & {
  task?: TaskName;
  note?: string;
  /** A hand-off's comment on the subject (lib/reply.ts handOffBody), once posted. */
  handOff?: number;
};

/**
 * What the base works with: the router's clients, and where the run's state goes. With
 * `markWriter`, the run's name, the run keeps pending marks (lib/pending.ts) in its subject's repo.
 */
export type BaseContext = RouterContext & { stateFile: string; markWriter?: string };
