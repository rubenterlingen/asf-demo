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
  /** Runs per task since the last human input. */
  runs: Record<string, number>;
};

/** One piece of human input as it is now on GitHub. */
export type Input = { id: string; nodeId: string; updatedAt: string; eyes: boolean };

/** All human input on a subject as it is now. */
export type Snapshot = {
  /** The subject itself; `humanEdit` is false when its last editor wasn't a human. */
  subject: { nodeId: string; editedAt: string | null; humanEdit: boolean; eyes: boolean };
  comments: Input[];
  reviews: Input[];
  reviewComments: Input[];
};

const MARKER_START = "<!-- asf-status ";
const PATTERN = /<!-- asf-status (\{.*\}) -->/s;
const INPUT_KINDS = ["comments", "reviews", "reviewComments"] as const;

export const isStatusComment = (body: string): boolean => body.includes(MARKER_START);

const nothingSeen = (): Seen => ({ body: null, comments: {}, reviews: {}, reviewComments: {} });

function emptyMarker(): Marker {
  return { v: 1, input: nothingSeen(), handled: nothingSeen(), current: null, runs: {} };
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

/** Whether `now` has human input that `seen` hasn't (new, edited or deleted), and which of it has 👀. */
function compare(seen: Seen, now: Snapshot): { changed: boolean; withEyes: string[] } {
  let changed = false;
  const withEyes: string[] = [];
  if (now.subject.humanEdit && now.subject.editedAt !== seen.body) {
    changed = true;
    if (now.subject.eyes) withEyes.push(now.subject.nodeId);
  }
  for (const kind of INPUT_KINDS) {
    for (const input of now[kind]) {
      if (seen[kind][input.id] === input.updatedAt) continue;
      changed = true;
      if (input.eyes) withEyes.push(input.nodeId);
    }
    const ids = new Set(now[kind].map((input) => input.id));
    if (Object.keys(seen[kind]).some((id) => !ids.has(id))) changed = true;
  }
  return { changed, withEyes };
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
 * succeeds, and the input as of now, which becomes `handled` when it does.
 */
export function startRun(
  marker: Marker,
  now: Snapshot,
  run: { task: string; runId: string },
): { marker: Marker; toHandle: string[]; input: Seen } {
  const runs = compare(marker.input, now).changed ? {} : { ...marker.runs };
  runs[run.task] = (runs[run.task] ?? 0) + 1;
  const input = see(marker.input, now);
  return {
    marker: { ...marker, input, current: { task: run.task, runId: run.runId }, runs },
    toHandle: compare(marker.handled, now).withEyes,
    input,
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
