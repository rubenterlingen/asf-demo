// Human input on a subject: what it is now, what a run saw at its start, and what changed since
// some moment. A run keeps the snapshot it read at its start as what it saw.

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

const KIND_NAMES = { comments: "comment", reviews: "review", reviewComments: "review comment" } as const;
const INPUT_KINDS = Object.keys(KIND_NAMES) as (keyof typeof KIND_NAMES)[];

/** One piece of human input that is new or edited since some moment. */
export type Change = {
  kind: "body" | (typeof KIND_NAMES)[keyof typeof KIND_NAMES];
  state: "new" | "edited";
  where: string;
};

/** A piece of human input, the body edit included, under a key that is the same in every snapshot. */
type Item = {
  key: string;
  kind: Change["kind"];
  nodeId: string;
  url: string;
  /** Null for the body edit, which is always an edit. */
  createdAt: string | null;
  updatedAt: string;
  eyes: boolean;
};

function items(now: Snapshot): Item[] {
  const list: Item[] = [];
  const { subject } = now;
  if (subject.humanEdit && subject.editedAt) {
    const { nodeId, url, eyes } = subject;
    list.push({ key: "body", kind: "body", nodeId, url, createdAt: null, updatedAt: subject.editedAt, eyes });
  }
  for (const kind of INPUT_KINDS) {
    for (const input of now[kind])
      list.push({ ...input, key: `${kind} ${input.id}`, kind: KIND_NAMES[kind] });
  }
  return list;
}

/** When each piece of input in `seen` was last changed, by key. */
const stamps = (seen: Snapshot): Map<string, string> =>
  new Map(items(seen).map((item) => [item.key, item.updatedAt]));

/**
 * The human input last changed at or after `cutoff` (a time in ms; none means all of it), with the
 * node IDs of what has no 👀 of the App's yet. Only 👀 counts: a 🚀 from older runs is on input
 * they handled.
 */
function changedAtOrAfter(
  cutoff: number | undefined,
  now: Snapshot,
): { changes: Change[]; withoutEyes: string[] } {
  const since = (time: string) => cutoff === undefined || Date.parse(time) >= cutoff;
  const changed = items(now).filter((item) => since(item.updatedAt));
  return {
    changes: changed.map((item) => ({
      kind: item.kind,
      state: item.createdAt !== null && since(item.createdAt) ? "new" : "edited",
      where: item.url,
    })),
    withoutEyes: changed.filter((item) => !item.eyes).map((item) => item.nodeId),
  };
}

/** The input no reply has handled yet: changed at or after `handled`. */
export const changesSince = (handled: number | undefined, now: Snapshot): Change[] =>
  changedAtOrAfter(handled, now).changes;

/** The node IDs of the input no reply has handled yet that has no 👀. */
export const unacknowledged = (handled: number | undefined, now: Snapshot): string[] =>
  changedAtOrAfter(handled, now).withoutEyes;

/** When a human last gave input that is still there, in ms; undefined when there is none. */
export function lastInputAt(now: Snapshot): number | undefined {
  const times = items(now).map((item) => Date.parse(item.updatedAt));
  return times.length ? Math.max(...times) : undefined;
}

/** Whether `now` has human input that is new or edited since `seen`. A deletion isn't input. */
export function hasNewInput(seen: Snapshot, now: Snapshot): boolean {
  const before = stamps(seen);
  return items(now).some((item) => before.get(item.key) !== item.updatedAt);
}

/**
 * The node IDs of what has the App's 👀 and hasn't changed since `seen`: the input a run saw at its
 * start, and the subject unless a human edited it since.
 */
export function eyesOnSeen(seen: Snapshot, now: Snapshot): string[] {
  const before = stamps(seen);
  const unchanged = (item: Item) => before.get(item.key) === item.updatedAt;
  const all = items(now);
  const body = all.find((item) => item.key === "body");
  const nodeIds: string[] = [];
  if (now.subject.eyes && (!body || unchanged(body))) nodeIds.push(now.subject.nodeId);
  for (const item of all) if (item !== body && item.eyes && unchanged(item)) nodeIds.push(item.nodeId);
  return nodeIds;
}

/** The changes as a Markdown list, for a task's prompt. */
export function renderChanges(changes: Change[]): string {
  if (!changes.length) return "None.";
  return changes.map((c) => `- ${c.state} ${c.kind}: ${c.where}`).join("\n");
}
