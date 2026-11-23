// The event the router receives: from the webhook receiver, made from GitHub's or Jira's delivery
// (lib/receiver.ts, lib/jira-webhook.ts), or from the base's end of a run (`input-pending`, `retry`).
import { isKey, parseRepo, type Kind, type SubjectRef } from "./subject.ts";

export type Event = {
  subject: SubjectRef;
  kind: Kind;
  /**
   * GitHub's webhook event name, `input-pending`, or `retry`. Jira's events come in GitHub's names:
   * a ticket's labels and edits as `issues`, its comments as `issue_comment`.
   */
  event: string;
  /** GitHub's action for the event, such as `created` or `labeled`. */
  action: string | null;
  actor: string;
  label: string | null;
  /** The comment or review comment the event is about. */
  commentId: number | null;
  /** A retry's task: the one whose run failed. */
  task: string | null;
  /** Which try of its task the event starts: 1, or more for a retry. */
  try: number;
};

/** Events whose sender, when it isn't the App, gives human input. Deleting a comment gives none. */
const INPUT_ACTIONS: Record<string, string[]> = {
  issue_comment: ["created", "edited"],
  pull_request_review: ["submitted", "edited"],
  pull_request_review_comment: ["created", "edited"],
  issues: ["edited"],
  pull_request: ["edited"],
};

export const isInputEvent = (event: Event): boolean =>
  event.action !== null && (INPUT_ACTIONS[event.event]?.includes(event.action) ?? false);

/** Reads an event's payload as JSON. A malformed one throws, naming what's wrong. */
export function parseEvent(json: string): Event {
  const payload = JSON.parse(json) as Record<string, unknown>;
  const text = (name: string): string => {
    const value = payload[name];
    if (typeof value !== "string" || !value) throw new Error(`The event's ${name} must be a string.`);
    return value;
  };
  const optional = (name: string): string | null => (payload[name] == null ? null : text(name));
  const id = (name: string): number => {
    const value = payload[name];
    if (typeof value !== "number" || !Number.isInteger(value))
      throw new Error(`The event's ${name} must be a number.`);
    return value;
  };
  const kind = text("kind");
  if (kind !== "ticket" && kind !== "pr")
    throw new Error(`The event's kind must be ticket or pr, not '${kind}'.`);
  // A GitHub number comes as a number, a Jira key as a string.
  const key = String(payload.number);
  if (!isKey(key)) throw new Error("The event's number must be a ticket or PR number, or a Jira key.");
  return {
    subject: { repo: parseRepo(text("repo")), key },
    kind,
    event: text("event"),
    action: optional("action"),
    actor: text("actor"),
    label: optional("label"),
    commentId: payload.comment_id == null ? null : id("comment_id"),
    task: optional("task"),
    try: payload.try == null ? 1 : id("try"),
  };
}
