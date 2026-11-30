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
  // `agent` a person adds to a ticket starts its plan, unless a task label says a task is at work.
  // `agent` the App adds, as on a retro ticket, starts nothing: the factory waits for a person there.
  {
    when: {
      event: "issues",
      action: "labeled",
      label: "agent",
      kind: "ticket",
      lacksLabels: ["agent:plan", "agent:implement"],
      human: true,
    },
    task: "plan",
  },
  // On a PR, the event picks the task: a PR that opens, gets `agent` or `agent:review`, or gets a
  // push, by a human or the App, gets a review.
  { when: { event: "pull_request", action: "opened", kind: "pr" }, task: "review" },
  { when: { event: "pull_request", action: "labeled", label: "agent:review", kind: "pr" }, task: "review" },
  {
    when: { event: "pull_request", action: "labeled", label: "agent", kind: "pr", human: true },
    task: "review",
  },
  { when: { event: "pull_request", action: "synchronize", kind: "pr" }, task: "review" },
  // Input that waited for a run's end goes where input goes.
  { when: { event: "input-pending", kind: "ticket" }, task: "plan" },
  { when: { event: "input-pending", kind: "pr" }, task: "comment-response" },
  // Human input on a ticket goes to plan, which carries on the grilling; on a PR, to a comment response.
  { when: { input: true, kind: "ticket" }, task: "plan" },
  { when: { input: true, kind: "pr" }, task: "comment-response" },
];
