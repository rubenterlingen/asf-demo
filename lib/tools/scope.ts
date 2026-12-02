// What the factory tool server knows of the task at work, which the runner hands it at the task's
// start (server.ts): the task, its subject, its tags, and what the run as a whole knows. The agent
// never names any of it in a call: no tool takes a repo, project or URL.
import type { SubjectRef } from "../subject.ts";

/** The factory tools, by name: the reads, the writes, then the one that sets the checkout up. */
export const READ_TOOLS = ["read_conversation", "find_tickets", "read_checks", "read_run_log"] as const;
export const WRITE_TOOLS = [
  "reply",
  "update_working_comment",
  "hand_off",
  "direct_run",
  "set_labels",
  "write_plan",
  "open_pr",
  "submit_review",
  "file_retro_ticket",
  "file_ticket",
  "link_ticket",
] as const;
export const CHECKOUT_TOOLS = ["prepare_checkout"] as const;
export type ToolName =
  (typeof READ_TOOLS)[number] | (typeof WRITE_TOOLS)[number] | (typeof CHECKOUT_TOOLS)[number];

/**
 * What the run as a whole knows, which outlasts each task: the runner keeps it, and hands it to the
 * server with every task's scope. The server keeps none of its own.
 */
export type RunScope = {
  /** The run's own subject, where its working comment is. */
  subject: SubjectRef;
  /** Whether this task is the run's first: plan goes on to implement without a go only then. */
  first: boolean;
  /** The tasks the run has done before this one, each on its subject by key, whether it pushed, and whether a plan stopped it. */
  done: { task: string; key: string; pushed?: boolean; stopped?: boolean }[];
  /** The retro tickets the run's earlier tasks filed: a run files at most 10. */
  retroTickets?: number;
};

export type ToolScope = {
  task: string;
  /**
   * A plan beside a working task (Q272, Q286): that task, on its subject by key. Its writes are
   * reply, write_plan and direct_run alone, and its checkout is a throwaway copy.
   */
  beside?: { task: string; key: string };
  run: RunScope;
  /** The run attempt, by its name in the replies' tags: its writes in the journal carry it. */
  runName: string;
  /** The run's subject: its key names its ticket tracker, its repo is the run's target. */
  subject: SubjectRef;
  /** Where the git host's API is, as in GITHUB_API_URL, and its web pages, as in GITHUB_SERVER_URL. */
  apiUrl: string;
  serverUrl: string;
  /** The hidden line that ends each of the run's replies (lib/reply.ts). */
  replyTag: string;
  /** The run's working comment, on the run's own subject, which update_working_comment rewrites. */
  workingComment?: { id: number };
  /** The run's branch: the head of the PR open_pr stages. One that isn't the factory's (lib/tasks.ts isFactoryBranch): plan only answers there (Q283). */
  branch: string;
  /** The App's login: a PR is the factory's when the App opened it (lib/tasks.ts isFactoryPr). */
  app: string;
  /** A PR's head commit as the run began: the commit its review covers. */
  head?: string;
  /** The run log, where each call gets a line (lib/run-log.ts). */
  runLog: string;
  /** The writes the task has made, one JSON line each, in the runner's own folder: the server reads it on every call. */
  journal: string;
  /** Written when a write held a secret: the run has failed, and End fails it. */
  failFile: string;
  /** A retro's: the folder of the logs of the runs on its PR, by run name (lib/retro-inputs.ts). */
  runLogs?: string;
  /** The factory's own repo, owner/name: a retro's factory tickets go in its tracker. */
  factory?: string;
};
