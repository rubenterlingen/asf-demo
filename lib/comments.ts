// The factory's comments on a subject: on the subject itself through its ticket tracker, or in a
// review thread of a PR, through the git host.
import { issueRef, type GitHub } from "./github.ts";
import type { SubjectRef } from "./subject.ts";
import type { TicketTracker } from "./tracker.ts";

/** The factory's comments on `subject`, or with `thread`, in that review thread of the PR. */
export function commentsOn(tracker: TicketTracker, gh: GitHub, subject: SubjectRef) {
  return {
    /** Posts a comment; returns its ID. */
    create: (body: string, thread?: number): Promise<number> =>
      thread === undefined
        ? tracker.comment(subject, body)
        : gh.createComment(issueRef(subject), body, thread),
    /** Replaces a comment's body; false when it's gone. */
    update: (id: number, body: string, thread?: number): Promise<boolean> =>
      thread === undefined
        ? tracker.updateComment(subject, id, body)
        : gh.updateComment(subject.repo, id, body, thread),
    /** Deletes a comment; one that's gone already is fine. */
    delete: (id: number, thread?: number): Promise<void> =>
      thread === undefined ? tracker.deleteComment(subject, id) : gh.deleteComment(subject.repo, id, thread),
  };
}
