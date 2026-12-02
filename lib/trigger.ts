// The trigger a run starts on, whatever starts it: a GitHub webhook event that a team repo's workflow
// passes on as its own (`triggerFromWebhook`), a Jira one the receiver passes on as JSON
// (lib/jira-webhook.ts, `parseTrigger`), or `resume`, when the factory itself starts a run: a
// retry, or a hand-off to another subject. A trigger only names the subject to look at, and who
// caused it: what the run does comes from the subject's state (lib/router.ts).
import { isKey, parseRepo, repoPath, type Kind, type SubjectRef } from "./subject.ts";

export type Trigger = {
  subject: SubjectRef;
  /** What the trigger said the subject is; a resume reads it from the subject. */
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
  /** The comment or review comment the trigger is about. */
  commentId: number | null;
};

/** The trigger of a run that the factory started itself. */
export const resume = (subject: SubjectRef, actor: string): Trigger => ({
  subject,
  event: "resume",
  action: null,
  actor,
  label: null,
  commentId: null,
});

/** GitHub's events whose sender, when it isn't the App, gives human input. Deleting a comment gives none. */
const INPUT_ACTIONS: Record<string, string[]> = {
  issue_comment: ["created", "edited"],
  pull_request_review: ["submitted", "edited"],
  pull_request_review_comment: ["created", "edited"],
  issues: ["edited"],
  pull_request: ["edited"],
};

export const isInputTrigger = (trigger: Trigger): boolean =>
  trigger.action !== null && (INPUT_ACTIONS[trigger.event]?.includes(trigger.action) ?? false);

/** Reads a trigger as JSON. A malformed one throws, naming what's wrong. */
export function parseTrigger(json: string): Trigger {
  const payload = JSON.parse(json) as Record<string, unknown>;
  const text = (name: string): string => {
    const value = payload[name];
    if (typeof value !== "string" || !value) throw new Error(`The trigger's ${name} must be a string.`);
    return value;
  };
  const optional = (name: string): string | null => (payload[name] == null ? null : text(name));
  const id = (name: string): number => {
    const value = payload[name];
    if (typeof value !== "number" || !Number.isInteger(value))
      throw new Error(`The trigger's ${name} must be a number.`);
    return value;
  };
  const kind = text("kind");
  if (kind !== "ticket" && kind !== "pr")
    throw new Error(`The trigger's kind must be ticket or pr, not '${kind}'.`);
  // A GitHub number comes as a number, a Jira key as a string.
  const key = String(payload.number);
  if (!isKey(key)) throw new Error("The trigger's number must be a ticket or PR number, or a Jira key.");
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

/**
 * A trigger as the JSON `parseTrigger` reads, for a run started on it in another queue: that run
 * checks it, and who caused it, as this one did. A resume, which names no kind, has none: the run
 * started without one resumes as well.
 */
export function triggerJson(trigger: Trigger): string | undefined {
  if (trigger.event === "resume" || !trigger.kind) return undefined;
  return JSON.stringify({
    repo: repoPath(trigger.subject.repo),
    number: /^\d+$/.test(trigger.subject.key) ? Number(trigger.subject.key) : trigger.subject.key,
    kind: trigger.kind,
    event: trigger.event,
    action: trigger.action,
    actor: trigger.actor,
    label: trigger.label,
    comment_id: trigger.commentId,
  });
}

/** The part of a GitHub webhook payload a trigger is made from. */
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

/** The trigger of GitHub's webhook event `name` with payload `webhook`; undefined when it has no subject. */
export function triggerFromWebhook(name: string, webhook: Webhook): Trigger | undefined {
  const number = webhook.issue?.number ?? webhook.pull_request?.number;
  if (!SUBJECT_EVENTS.has(name) || number === undefined || !webhook.repository) return undefined;
  return parseTrigger(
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
