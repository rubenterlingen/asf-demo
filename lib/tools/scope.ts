// What the factory tool server knows of its run, from a file Begin writes: the run's task, its subject
// and its tags. The agent never names any of it in a call: no tool takes a repo, project or URL.
import { readFileSync } from "node:fs";
import type { SubjectRef } from "../subject.ts";

/** The factory tools, by name: the reads every task but smoke gets, then the writes. */
export const READ_TOOLS = ["read_conversation", "find_tickets", "read_checks", "read_run_log"] as const;
export const WRITE_TOOLS = [
  "reply",
  "update_working_comment",
  "hand_off",
  "set_labels",
  "write_plan",
  "open_pr",
  "submit_review",
  "file_retro_ticket",
  "file_ticket",
  "link_ticket",
] as const;
export type ToolName = (typeof READ_TOOLS)[number] | (typeof WRITE_TOOLS)[number];

export type ToolScope = {
  task: string;
  /** The run attempt, by its name in the replies' tags: its writes in the journal carry it. */
  run: string;
  /** The run's subject: its key names its ticket tracker, its repo is the run's target. */
  subject: SubjectRef;
  /** Where the git host's API is, as in GITHUB_API_URL, and its web pages, as in GITHUB_SERVER_URL. */
  apiUrl: string;
  serverUrl: string;
  /** The hidden line that ends each of the run's replies (lib/reply.ts). */
  replyTag: string;
  /** Triage's: the tag its replies carry once it handed its input on to a comment response. */
  handoffTag?: string;
  /** The run's working comment, which update_working_comment rewrites; `thread` for one in a review thread. */
  workingComment?: { id: number; thread?: number };
  /** The run's branch: the head of the PR open_pr stages. */
  branch: string;
  /** A PR's head commit as the run began: the commit its review covers. */
  head?: string;
  /** The run log, where each call gets a line (lib/run-log.ts). */
  runLog: string;
  /**
   * The writes the run has made, one JSON line each: the server reads it on every call, as the
   * agent's CLI may start it afresh for each of its iterations.
   */
  journal: string;
  /** Written when a write held a secret: the run has failed, and End fails it. */
  failFile: string;
  /** A retro's: the folder of the logs of the runs on its PR, by run name (lib/retro-inputs.ts). */
  runLogs?: string;
  /** The factory's own repo, owner/name: a retro's factory tickets go in its tracker. */
  factory?: string;
};

export const readScope = (file: string): ToolScope => JSON.parse(readFileSync(file, "utf8")) as ToolScope;
