// Human input on a subject: what it is now, what a run saw at its start, and what is newer than
// some moment.

/** The human input as of some moment: an `updatedAt` per database ID, and the last human body edit. */
export type Seen = {
  body: string | null;
  comments: Record<string, string>;
  reviews: Record<string, string>;
  reviewComments: Record<string, string>;
};

/** One piece of human input as it is now on GitHub. */
export type Input = {
  id: string;
  nodeId: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  eyes: boolean;
};

/** All human input on a subject as it is now. */
export type Snapshot = {
  /** The subject itself; `humanEdit` is false when its last editor wasn't a human. */
  subject: { nodeId: string; url: string; editedAt: string | null; humanEdit: boolean; eyes: boolean };
  comments: Input[];
  reviews: Input[];
  reviewComments: Input[];
};

const INPUT_KINDS = ["comments", "reviews", "reviewComments"] as const;
const KIND_NAMES = { comments: "comment", reviews: "review", reviewComments: "review comment" } as const;

/** One piece of human input that is new or edited since some moment. */
export type Change = {
  kind: "body" | (typeof KIND_NAMES)[keyof typeof KIND_NAMES];
  state: "new" | "edited";
  where: string;
};

/** Whether `time` is at or after `since`; with no `since`, everything is. */
const atOrAfter = (time: string, since: number | undefined): boolean =>
  since === undefined || Date.parse(time) >= since;

/**
 * The human input last changed at or after `since` (a time in ms), with the node IDs of what has
 * no 👀 of the App's yet. Only 👀 counts: a 🚀 from older runs is on input they handled.
 */
function newerThan(since: number | undefined, now: Snapshot): { changes: Change[]; withoutEyes: string[] } {
  const changes: Change[] = [];
  const withoutEyes: string[] = [];
  const { subject } = now;
  if (subject.humanEdit && subject.editedAt && atOrAfter(subject.editedAt, since)) {
    changes.push({ kind: "body", state: "edited", where: subject.url });
    if (!subject.eyes) withoutEyes.push(subject.nodeId);
  }
  for (const kind of INPUT_KINDS) {
    for (const input of now[kind]) {
      if (!atOrAfter(input.updatedAt, since)) continue;
      const state = atOrAfter(input.createdAt, since) ? "new" : "edited";
      changes.push({ kind: KIND_NAMES[kind], state, where: input.url });
      if (!input.eyes) withoutEyes.push(input.nodeId);
    }
  }
  return { changes, withoutEyes };
}

/** What changed since `handled`: the input no reply has handled yet. */
export const changesSince = (handled: number | undefined, now: Snapshot): Change[] =>
  newerThan(handled, now).changes;

/** The node IDs of the human input no reply has handled yet that has no 👀. */
export const unacknowledged = (handled: number | undefined, now: Snapshot): string[] =>
  newerThan(handled, now).withoutEyes;

/** When a human last gave input that is still there, in ms; undefined when there is none. */
export function lastInputAt(now: Snapshot): number | undefined {
  const times = INPUT_KINDS.flatMap((kind) => now[kind].map((input) => Date.parse(input.updatedAt)));
  if (now.subject.humanEdit && now.subject.editedAt) times.push(Date.parse(now.subject.editedAt));
  return times.length ? Math.max(...times) : undefined;
}

/** The human input in `now`, as a run sees it at its start. */
export function see(now: Snapshot): Seen {
  const updated = (inputs: Input[]) => Object.fromEntries(inputs.map((input) => [input.id, input.updatedAt]));
  return {
    body: now.subject.humanEdit ? now.subject.editedAt : null,
    comments: updated(now.comments),
    reviews: updated(now.reviews),
    reviewComments: updated(now.reviewComments),
  };
}

/** Whether the body was edited by a human since `seen`. */
const bodyEdited = (seen: Seen, now: Snapshot): boolean =>
  now.subject.humanEdit && now.subject.editedAt !== seen.body;

/** Whether `now` has human input that `seen` hasn't: new, edited or deleted. */
export function hasNewInput(seen: Seen, now: Snapshot): boolean {
  if (bodyEdited(seen, now)) return true;
  return INPUT_KINDS.some((kind) => {
    const ids = new Set(now[kind].map((input) => input.id));
    return (
      now[kind].some((input) => seen[kind][input.id] !== input.updatedAt) ||
      Object.keys(seen[kind]).some((id) => !ids.has(id))
    );
  });
}

/**
 * The node IDs of what has the App's 👀 and hasn't changed since `seen`: the input a run saw at its
 * start, and the subject unless a human edited it since.
 */
export function eyesOnSeen(seen: Seen, now: Snapshot): string[] {
  const nodeIds: string[] = [];
  if (now.subject.eyes && !bodyEdited(seen, now)) nodeIds.push(now.subject.nodeId);
  for (const kind of INPUT_KINDS) {
    for (const input of now[kind]) {
      if (input.eyes && seen[kind][input.id] === input.updatedAt) nodeIds.push(input.nodeId);
    }
  }
  return nodeIds;
}

/** The changes as a Markdown list, for a task's prompt. */
export function renderChanges(changes: Change[]): string {
  if (!changes.length) return "None.";
  return changes.map((c) => `- ${c.state} ${c.kind}: ${c.where}`).join("\n");
}
