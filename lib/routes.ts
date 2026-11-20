// The routing table: which task an event starts. The first route that matches wins.
import type { Kind } from "./subject.ts";
import type { TaskName } from "./tasks.ts";

export type Route = {
  when: {
    event?: string;
    action?: string;
    label?: string;
    kind?: Kind;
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
  { when: { event: "input-pending" }, task: "comment-response" },
  { when: { input: true }, task: "comment-response" },
  { when: { action: "labeled", label: "agent:smoke" }, task: "smoke" },
];
