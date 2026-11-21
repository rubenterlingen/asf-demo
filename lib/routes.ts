// The routing table: which task an event starts. The first route that matches wins.
import type { Kind } from "./subject.ts";
import type { TaskName } from "./tasks.ts";

export type Route = {
  when: {
    event?: string;
    action?: string;
    label?: string;
    kind?: Kind;
    /** Matches a subject that has this label. */
    hasLabel?: string;
    /** Matches a subject that has none of these labels. */
    lacksLabels?: string[];
    /** Matches human input: a comment, review or edit by someone who directs the factory. */
    input?: true;
  };
  task: TaskName;
};

export const ROUTES: Route[] = [
  {
    when: { event: "issues", action: "labeled", label: "agent:implement", kind: "ticket" },
    task: "implement",
  },
  { when: { event: "issues", action: "labeled", label: "agent:plan", kind: "ticket" }, task: "plan" },
  {
    when: {
      event: "issues",
      action: "labeled",
      label: "agent",
      kind: "ticket",
      lacksLabels: ["agent:plan", "agent:implement"],
    },
    task: "triage",
  },
  { when: { event: "issues", action: "labeled", label: "agent", kind: "ticket" }, task: "comment-response" },
  {
    when: { event: "pull_request", action: "labeled", label: "agent", kind: "pr" },
    task: "comment-response",
  },
  { when: { event: "input-pending" }, task: "comment-response" },
  { when: { input: true, hasLabel: "agent:plan" }, task: "plan" },
  { when: { input: true }, task: "comment-response" },
  { when: { action: "labeled", label: "agent:smoke" }, task: "smoke" },
];
