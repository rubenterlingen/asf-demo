// The hidden marker at the bottom of a status comment, and how human input changes it.

/** The human input as of some moment: an `updatedAt` per database ID, and the last human body edit. */
export type Seen = {
  body: string | null;
  comments: Record<string, string>;
  reviews: Record<string, string>;
  reviewComments: Record<string, string>;
};

export type Marker = {
  v: 1;
  /** The human input when the last run started: new input since then resets `runs`. */
  input: Seen;
  /** The human input when the last successful run started: newer input gets 🚀 once a run succeeds. */
  handled: Seen;
  /** The task running now, so the router knows what to restart. */
  current: { task: string; runId: string } | null;
  /** The run that began last: once it isn't `current`, the router knows it has ended. */
  started: string | null;
  /** Runs per task since the last human input. */
  runs: Record<string, number>;
};

/** One piece of human input as it is now on GitHub. */
export type Input = { id: string; nodeId: string; url: string; updatedAt: string; eyes: boolean };

/** All human input on a subject as it is now. */
export type Snapshot = {
  /** The subject itself; `humanEdit` is false when its last editor wasn't a human. */
  subject: { nodeId: string; url: string; editedAt: string | null; humanEdit: boolean; eyes: boolean };
  comments: Input[];
  reviews: Input[];
  reviewComments: Input[];
};

const MARKER_START = "<!-- asf-status ";
const PATTERN = /<!-- asf-status (\{.*\}) -->/s;
const INPUT_KINDS = ["comments", "reviews", "reviewComments"] as const;
const KIND_NAMES = { comments: "comment", reviews: "review", reviewComments: "review comment" } as const;

/** One piece of human input that is new, edited or deleted since some moment. */
export type Change = {
  kind: "body" | (typeof KIND_NAMES)[keyof typeof KIND_NAMES];
  state: "new" | "edited" | "deleted";
  /** A link to it, or its database ID once it's deleted. */
  where: string;
};

export const isStatusComment = (body: string): boolean => body.includes(MARKER_START);

/** The marker as written at the end of a status comment, character for character. */
export const markerText = (body: string): string => body.slice(Math.max(0, body.indexOf(MARKER_START)));

const nothingSeen = (): Seen => ({ body: null, comments: {}, reviews: {}, reviewComments: {} });

function emptyMarker(): Marker {
  return { v: 1, input: nothingSeen(), handled: nothingSeen(), current: null, started: null, runs: {} };
}

/** Reads the marker from a status comment. A missing, broken or unknown one reads as empty. */
export function parseMarker(text: string | undefined): Marker {
  const json = text ? PATTERN.exec(text)?.[1] : undefined;
  if (!json) return emptyMarker();
  try {
    const parsed = JSON.parse(json) as Partial<Marker>;
    return parsed.v === 1 ? { ...emptyMarker(), ...parsed } : emptyMarker();
  } catch {
    return emptyMarker();
  }
}

export function renderStatus(visible: string, marker: Marker): string {
  return `${visible}\n\n${MARKER_START}${JSON.stringify(marker)} -->`;
}

/**
 * The human input in `now` that `seen` hasn't (new, edited or deleted), and the node IDs of what's
 * still there, split by whether it has the App's 👀.
 */
function compare(
  seen: Seen,
  now: Snapshot,
): { changes: Change[]; withEyes: string[]; withoutEyes: string[] } {
  const changes: Change[] = [];
  const withEyes: string[] = [];
  const withoutEyes: string[] = [];
  if (now.subject.humanEdit && now.subject.editedAt !== seen.body) {
    changes.push({ kind: "body", state: "edited", where: now.subject.url });
    (now.subject.eyes ? withEyes : withoutEyes).push(now.subject.nodeId);
  }
  for (const kind of INPUT_KINDS) {
    const deleted = new Set(Object.keys(seen[kind]));
    for (const input of now[kind]) {
      deleted.delete(input.id);
      const before = seen[kind][input.id];
      if (before === input.updatedAt) continue;
      changes.push({ kind: KIND_NAMES[kind], state: before ? "edited" : "new", where: input.url });
      (input.eyes ? withEyes : withoutEyes).push(input.nodeId);
    }
    for (const id of deleted) changes.push({ kind: KIND_NAMES[kind], state: "deleted", where: id });
  }
  return { changes, withEyes, withoutEyes };
}

/** The node IDs of human input the last successful run didn't handle, and that has no 👀 yet. */
export const unacknowledged = (marker: Marker, now: Snapshot): string[] =>
  compare(marker.handled, now).withoutEyes;

/** Whether `now` has human input that `seen` hasn't. */
export const hasNewInput = (seen: Seen, now: Snapshot): boolean => compare(seen, now).changes.length > 0;

/** The changes as a Markdown list, for a task's prompt. */
export function renderChanges(changes: Change[]): string {
  if (!changes.length) return "None.";
  return changes.map((c) => `- ${c.state} ${c.kind}: ${c.where}`).join("\n");
}

function see(before: Seen, now: Snapshot): Seen {
  const updated = (inputs: Input[]) => Object.fromEntries(inputs.map((input) => [input.id, input.updatedAt]));
  return {
    body: now.subject.humanEdit ? now.subject.editedAt : before.body,
    comments: updated(now.comments),
    reviews: updated(now.reviews),
    reviewComments: updated(now.reviewComments),
  };
}

/**
 * Starts a run of `task`. Returns the new marker, the node IDs of the input to give 🚀 if the run
 * succeeds, the input as of now, which becomes `handled` when it does, and what changed since the
 * last successful run.
 */
export function startRun(
  marker: Marker,
  now: Snapshot,
  run: { task: string; runId: string },
): { marker: Marker; toHandle: string[]; input: Seen; changes: Change[] } {
  const runs = hasNewInput(marker.input, now) ? {} : { ...marker.runs };
  runs[run.task] = (runs[run.task] ?? 0) + 1;
  const input = see(marker.input, now);
  const sinceHandled = compare(marker.handled, now);
  return {
    marker: { ...marker, input, current: { task: run.task, runId: run.runId }, started: run.runId, runs },
    // The subject's 👀 can also be for a label, which the marker doesn't track.
    toHandle: [...new Set([...sinceHandled.withEyes, ...(now.subject.eyes ? [now.subject.nodeId] : [])])],
    input,
    changes: sinceHandled.changes,
  };
}

/** Ends a run, or returns undefined when a newer run owns the marker now. */
export function finishRun(
  marker: Marker,
  run: { runId: string; succeeded: boolean; input: Seen },
): Marker | undefined {
  if (marker.current?.runId !== run.runId) return undefined;
  return { ...marker, current: null, handled: run.succeeded ? run.input : marker.handled };
}
