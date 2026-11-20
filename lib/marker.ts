// The hidden marker at the bottom of a status comment, and how human input changes it.

/** Maps an item's database ID to its `updatedAt`. */
type Seen = Record<string, string>;

export type Marker = {
  v: 1;
  /** When a human last edited the ticket body or PR description. */
  body: string | null;
  comments: Seen;
  reviews: Seen;
  reviewComments: Seen;
  /** The task running now, so the router knows what to restart. */
  current: { task: string; runId: string } | null;
  /** Runs per task since the last human input. */
  runs: Record<string, number>;
};

/** One piece of human input as it is now on GitHub. */
export type Item = { id: string; nodeId: string; updatedAt: string; eyes: boolean };

/** All human input on a subject. */
export type Snapshot = {
  /** The subject itself; `humanEdit` is false when its last editor wasn't a human. */
  subject: { nodeId: string; editedAt: string | null; humanEdit: boolean; eyes: boolean };
  comments: Item[];
  reviews: Item[];
  reviewComments: Item[];
};

const PATTERN = /<!-- asf-status (\{.*\}) -->/s;
const KINDS = ["comments", "reviews", "reviewComments"] as const;

export function emptyMarker(): Marker {
  return { v: 1, body: null, comments: {}, reviews: {}, reviewComments: {}, current: null, runs: {} };
}

/** Reads the marker from a status comment. A missing, broken or unknown one reads as empty. */
export function parseMarker(text: string | undefined): Marker {
  const json = text?.match(PATTERN)?.[1];
  if (!json) return emptyMarker();
  try {
    const parsed = JSON.parse(json) as Partial<Marker>;
    return parsed.v === 1 ? { ...emptyMarker(), ...parsed } : emptyMarker();
  } catch {
    return emptyMarker();
  }
}

export function renderStatus(visible: string, marker: Marker): string {
  return `${visible}\n\n<!-- asf-status ${JSON.stringify(marker)} -->`;
}

/**
 * Compares the human input on GitHub with what the marker has seen. `changed` is true when there
 * is human input since the last run: new, edited or deleted. `handled` lists the node IDs of the
 * changed input that carries the router's 👀.
 */
export function diffInput(marker: Marker, now: Snapshot): { changed: boolean; handled: string[] } {
  let changed = false;
  const handled: string[] = [];

  if (now.subject.humanEdit && now.subject.editedAt !== marker.body) {
    changed = true;
    if (now.subject.eyes) handled.push(now.subject.nodeId);
  }

  for (const kind of KINDS) {
    const seen = marker[kind];
    for (const item of now[kind]) {
      if (seen[item.id] === item.updatedAt) continue;
      changed = true;
      if (item.eyes) handled.push(item.nodeId);
    }
    const ids = new Set(now[kind].map((item) => item.id));
    if (Object.keys(seen).some((id) => !ids.has(id))) changed = true;
  }

  return { changed, handled };
}

/** The marker for a run of `task` that starts now. */
export function startRun(marker: Marker, now: Snapshot, run: { task: string; runId: string }): Marker {
  const runs = diffInput(marker, now).changed ? {} : { ...marker.runs };
  runs[run.task] = (runs[run.task] ?? 0) + 1;
  const seen = (items: Item[]): Seen => Object.fromEntries(items.map((item) => [item.id, item.updatedAt]));
  return {
    v: 1,
    body: now.subject.humanEdit ? now.subject.editedAt : marker.body,
    comments: seen(now.comments),
    reviews: seen(now.reviews),
    reviewComments: seen(now.reviewComments),
    current: { task: run.task, runId: run.runId },
    runs,
  };
}
