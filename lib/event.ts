// The event a run starts on: a GitHub webhook event that a team repo's workflow passes on as its
// own (`eventFromWebhook`), a Jira one the receiver passes on as JSON (lib/jira-webhook.ts,
// `parseEvent`), or `resume`, when the factory itself starts a run: a retry, or a hand-off to
// another subject. A resume starts where the subject's state on its tracker says.
import { isKey, parseRepo, type Kind, type SubjectRef } from "./subject.ts";

export type Event = {
  subject: SubjectRef;
  /** What the event said the subject is; a resume reads it from the subject. */
  kind?: Kind;
  /**
   * GitHub's webhook event name, or `resume`. Jira's events come in GitHub's names: a ticket's
   * labels and edits as `issues`, its comments as `issue_comment`.
   */
  event: string;
  /** GitHub's action for the event, such as `created` or `labeled`. */
  action: string | null;
  actor: string;
  label: string | null;
  /** The comment or review comment the event is about. */
  commentId: number | null;
};

/** The event a run that the factory started itself begins with. */
export const resume = (subject: SubjectRef, actor: string): Event => ({
  subject,
  event: "resume",
  action: null,
  actor,
  label: null,
  commentId: null,
});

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
  };
}

/** The part of a GitHub webhook payload an event is made from. */
export type Webhook = {
  action?: string;
  repository?: { full_name: string };
  issue?: { number: number; pull_request?: unknown };
  pull_request?: { number: number };
  sender?: { login: string };
  label?: { name: string };
  comment?: { id: number };
  installation?: { id: number };
};

const SUBJECT_EVENTS = new Set([
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
]);

/** The event of GitHub's webhook event `name` with payload `webhook`; undefined when it has no subject. */
export function eventFromWebhook(name: string, webhook: Webhook): Event | undefined {
  const number = webhook.issue?.number ?? webhook.pull_request?.number;
  if (!SUBJECT_EVENTS.has(name) || number === undefined || !webhook.repository) return undefined;
  return parseEvent(
    JSON.stringify({
      repo: webhook.repository.full_name,
      number,
      kind: webhook.pull_request || webhook.issue?.pull_request ? "pr" : "ticket",
      event: name,
      action: webhook.action ?? null,
      actor: webhook.sender?.login ?? "",
      label: webhook.label?.name ?? null,
      comment_id: webhook.comment?.id ?? null,
    }),
  );
}
