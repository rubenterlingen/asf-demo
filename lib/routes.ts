// The routing table: which task an event starts. The first route that matches wins.
import type { Kind } from "./subject.ts";
import type { TaskName } from "./tasks.ts";
import { RETRO } from "./labels.ts";

export type Route = {
  when: {
    event?: string;
    action?: string;
    label?: string;
    kind?: Kind;
    /** Matches a subject that is open (true), or closed or merged (false). */
    open?: boolean;
    /** Matches a subject that has this label. */
    hasLabel?: string;
    /** Matches a subject that has none of these labels. */
    lacksLabels?: string[];
    /** Matches human input: a comment, review or edit by someone who directs the factory. */
    input?: true;
    /** Matches an event a person caused, not the App. */
    human?: true;
  };
  task: TaskName;
};

export const ROUTES: Route[] = [
  // A PR that closes, by anyone, and agent:retro on one that is closed: the router starts the
  // retro only when something went wrong on the PR (lib/retro.ts).
  { when: { event: "pull_request", action: "closed", kind: "pr", open: false }, task: "retro" },
  {
    when: { event: "pull_request", action: "labeled", label: RETRO, kind: "pr", open: false },
    task: "retro",
  },
  {
    when: { event: "issues", action: "labeled", label: "agent:implement", kind: "ticket" },
    task: "implement",
  },
  { when: { event: "issues", action: "labeled", label: "agent:plan", kind: "ticket" }, task: "plan" },
  { when: { event: "pull_request", action: "labeled", label: "agent:review", kind: "pr" }, task: "review" },
  // Every push to a PR with agent:review, a human's or the App's.
  {
    when: { event: "pull_request", action: "synchronize", kind: "pr", hasLabel: "agent:review" },
    task: "review",
  },
  // `agent` on a ticket or PR that has a task label starts nothing: that label's task is the one at work.
  // Nor does `agent` the App adds, as on a retro ticket: the factory waits for a person there.
  {
    when: {
      action: "labeled",
      label: "agent",
      lacksLabels: ["agent:plan", "agent:implement", "agent:review"],
      human: true,
    },
    task: "triage",
  },
  { when: { event: "input-pending" }, task: "comment-response" },
  { when: { input: true, hasLabel: "agent:plan" }, task: "plan" },
  { when: { input: true }, task: "comment-response" },
  { when: { action: "labeled", label: "agent:smoke" }, task: "smoke" },
];
