// Human input on a subject: what it is now, what a run saw at its start, and what changed since
// some moment. A run keeps the snapshot it read at its start as what it saw.

/** One piece of human input as it is now on GitHub. */
export type Input = {
  id: string;
  nodeId: string;
  url: string;
  createdAt: string;
  updatedAt: string;
};

/** All human input on a subject as it is now. */
export type Snapshot = {
  /** The subject itself; `humanEdit` is false when its last editor wasn't a human. */
  subject: { nodeId: string; url: string; editedAt: string | null; humanEdit: boolean };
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
};

function items(now: Snapshot): Item[] {
  const list: Item[] = [];
  const { subject } = now;
  if (subject.humanEdit && subject.editedAt) {
    const { nodeId, url } = subject;
    list.push({ key: "body", kind: "body", nodeId, url, createdAt: null, updatedAt: subject.editedAt });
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

/** The input no reply has handled yet: changed at or after `handled` (in ms; none means all of it). */
export function changesSince(handled: number | undefined, now: Snapshot): Change[] {
  const since = (time: string) => handled === undefined || Date.parse(time) >= handled;
  return items(now)
    .filter((item) => since(item.updatedAt))
    .map((item) => ({
      kind: item.kind,
      state: item.createdAt !== null && since(item.createdAt) ? "new" : "edited",
      where: item.url,
    }));
}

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

/** The changes as a Markdown list, for a task's prompt. */
export function renderChanges(changes: Change[]): string {
  if (!changes.length) return "None.";
  return changes.map((c) => `- ${c.state} ${c.kind}: ${c.where}`).join("\n");
}
