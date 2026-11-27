// What the ASF tool server knows of its run, from a file Begin writes: the run's task, its subject
// and its tags. The agent never names any of it in a call: no tool takes a repo, project or URL.
import { readFileSync } from "node:fs";
import type { Permissions } from "../github.ts";
import type { SubjectRef } from "../subject.ts";

/** The ASF tools, by name: the reads every task but smoke gets, then the writes. */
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
  /** The people in the conversation as the run started, the only ones a write may mention; read afresh when absent. */
  people?: string[];
  /** The tools the run's pass allows, on the sandbox route: fewer than its task's, never more. */
  allowed?: readonly string[];
  /** A retro's: the folder of the logs of the runs on its PR, by run name (lib/retro-inputs.ts). */
  runLogs?: string;
  /** ASF's own repo, owner/name: a retro's factory tickets go in its tracker. */
  factory?: string;
};

/**
 * Where a run on Actions keeps what its tool server writes (lib/tools/store.ts fileStore): the run
 * log, where each call gets a line (lib/run-log.ts); the journal of its writes, one JSON line each,
 * which the server reads on every call, as the agent's CLI may start it afresh; and the file
 * written when a write held a secret, so End fails the run.
 */
export type RunFiles = { runLog: string; journal: string; failFile: string };

export const readScope = (file: string): ToolScope & RunFiles =>
  JSON.parse(readFileSync(file, "utf8")) as ToolScope & RunFiles;

/**
 * The tool server's token on the target repo: Issues and Pull requests write, and the CI results
 * read_checks reads; never Contents write, so it can't push. On Actions the agent can read it in
 * the server's environment (same user, until the sandbox, #74), so it gives no more than the tools;
 * on the sandbox route only the asf function holds it.
 */
export const TOOLS_TOKEN: Permissions = {
  issues: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};

/** A retro's server's token on ASF's own repo: it files the factory's retro tickets, nothing more. */
export const FACTORY_TOKEN: Permissions = { issues: "write" };
