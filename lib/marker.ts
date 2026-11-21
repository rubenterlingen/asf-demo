// The hidden marker at the bottom of the intro comment, and how human input changes it.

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
  /** The human input when the last successful run started: what's newer is the next run's CHANGES. */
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

export const isIntroComment = (body: string): boolean => body.includes(MARKER_START);

const nothingSeen = (): Seen => ({ body: null, comments: {}, reviews: {}, reviewComments: {} });

function emptyMarker(): Marker {
  return { v: 1, input: nothingSeen(), handled: nothingSeen(), current: null, started: null, runs: {} };
}

/** Reads the marker from an intro comment. A missing, broken or unknown one reads as empty. */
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

export function renderIntro(visible: string, marker: Marker): string {
  return `${visible}\n\n${MARKER_START}${JSON.stringify(marker)} -->`;
}

/**
 * The human input in `now` that `seen` hasn't (new, edited or deleted), and the node IDs of what's
 * still there without the App's 👀. Only 👀 counts: a 🚀 from older runs is on input they handled.
 */
function compare(seen: Seen, now: Snapshot): { changes: Change[]; withoutEyes: string[] } {
  const changes: Change[] = [];
  const withoutEyes: string[] = [];
  if (now.subject.humanEdit && now.subject.editedAt !== seen.body) {
    changes.push({ kind: "body", state: "edited", where: now.subject.url });
    if (!now.subject.eyes) withoutEyes.push(now.subject.nodeId);
  }
  for (const kind of INPUT_KINDS) {
    const deleted = new Set(Object.keys(seen[kind]));
    for (const input of now[kind]) {
      deleted.delete(input.id);
      const before = seen[kind][input.id];
      if (before === input.updatedAt) continue;
      changes.push({ kind: KIND_NAMES[kind], state: before ? "edited" : "new", where: input.url });
      if (!input.eyes) withoutEyes.push(input.nodeId);
    }
    for (const id of deleted) changes.push({ kind: KIND_NAMES[kind], state: "deleted", where: id });
  }
  return { changes, withoutEyes };
}

/** The node IDs of human input the last successful run didn't handle, and that has no 👀 yet. */
export const unacknowledged = (marker: Marker, now: Snapshot): string[] =>
  compare(marker.handled, now).withoutEyes;

/**
 * The node IDs of what has the App's 👀 and hasn't changed since `seen`: the input a run saw at its
 * start, and the subject unless a human edited it since.
 */
export function eyesOnSeen(seen: Seen, now: Snapshot): string[] {
  const nodeIds: string[] = [];
  const { subject } = now;
  if (subject.eyes && !(subject.humanEdit && subject.editedAt !== seen.body)) nodeIds.push(subject.nodeId);
  for (const kind of INPUT_KINDS) {
    for (const input of now[kind]) {
      if (input.eyes && seen[kind][input.id] === input.updatedAt) nodeIds.push(input.nodeId);
    }
  }
  return nodeIds;
}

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
 * Starts a run of `task`. Returns the new marker, the input as of now, which becomes `handled` if
 * the run succeeds, and what changed since the last successful run.
 */
export function startRun(
  marker: Marker,
  now: Snapshot,
  run: { task: string; runId: string },
): { marker: Marker; input: Seen; changes: Change[] } {
  const runs = hasNewInput(marker.input, now) ? {} : { ...marker.runs };
  runs[run.task] = (runs[run.task] ?? 0) + 1;
  const input = see(marker.input, now);
  return {
    marker: { ...marker, input, current: { task: run.task, runId: run.runId }, started: run.runId, runs },
    input,
    changes: compare(marker.handled, now).changes,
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
