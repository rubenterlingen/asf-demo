// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, a mark when the reply handled no input, the run's task, and its tries. The tags in
// the App's replies are the factory's memory of a subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/**
 * Why a reply leaves the run's input unhandled: the run failed, timed out or was cancelled by
 * hand; triage handed the input to a comment response; or the task answers no input, as review.
 * A reply without a mark handled the input its run saw.
 */
const MARKS = ["failed", "handoff", "answers-no-input"] as const;
export type Mark = (typeof MARKS)[number];

/**
 * One of the App's comments, reviews or review comments; `commentId` only for a comment. Only a
 * body that ends with a tag is a run's reply: a review's body is, its inline findings aren't.
 */
export type Reply = { body: string; createdAt: string; commentId?: number };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/**
 * A run's tag, as written: `run` names the run and its attempt; `task` is null in a tag from before
 * tags named it; `tries` counts the quiet tries before this run, and the run itself.
 */
export type Tag = { run: string; startedAt: string; mark: Mark | null; task: string | null; tries: number };

/** The hidden line that ends each of a run's replies. A run stopped by new input posts no reply at all. */
export const replyTag = ({ run, startedAt, mark, task, tries }: Tag): string =>
  `<!-- asf-reply ${run} ${startedAt}${mark ? ` ${mark}` : ""}${task ? ` task=${task}` : ""}${tries > 1 ? ` tries=${String(tries)}` : ""} -->`;

/** The hidden line that ends the chain guard's pause: it isn't a run's reply. */
export const PAUSE_TAG = "<!-- asf-paused -->";

/**
 * The hidden line that ends a working comment, naming the run that owns it (lib/runs.ts
 * ownerName): it isn't a reply. A subject has one per run at work, and a run that replaces
 * another, or tries again, takes over its comment.
 */
export const workingTag = (run: string): string => `<!-- asf-working ${run} -->`;

/** The owner of a working comment whose run Actions hasn't named yet: no run ID looks like it. */
export const UNCLAIMED = "(unclaimed)";

/** What a run's working comment adds when new input waits for the run to end. */
export const WAITS_LINE = "Then I'll read your new comment.";

/**
 * A working comment's body: what the factory is doing (lib/tasks.ts workingText), with WAITS_LINE
 * when input `waits` for the run, and the run that owns it.
 */
export const workingBody = (text: string, run: string, { waits = false } = {}): string =>
  `${text}${waits ? ` ${WAITS_LINE}` : ""}\n\n${workingTag(run)}`;

/** Only the line at the very end of a body is its tag: one quoted or pasted above it isn't. */
const TAIL = new RegExp(
  String.raw`\s*<!-- asf-(?:reply (\S+) (\S+)(?: (${MARKS.join("|")}))?(?: task=(\S+))?(?: tries=(\d+))?|(paused)|working (\S+)) -->\s*$`,
);

/** What ends a body, and `text`, the rest of it. */
export type Ending = { text: string } & (
  { kind: "reply"; tag: Tag } | { kind: "pause" } | { kind: "working"; run: string } | { kind: "none" }
);

/** Reads the tag that ends a body: a run's reply tag, the pause's, a working comment's, or none. */
export function readTag(body: string): Ending {
  const match = TAIL.exec(body);
  if (!match) return { text: body, kind: "none" };
  const [all, run = "", startedAt = "", mark, task, tries, pause, working] = match;
  const text = body.slice(0, body.length - all.length);
  if (pause) return { text, kind: "pause" };
  if (working) return { text, kind: "working", run: working };
  const tag = {
    run,
    startedAt,
    mark: MARKS.find((m) => m === mark) ?? null,
    task: task ?? null,
    tries: Number(tries ?? 1),
  };
  return { text, kind: "reply", tag };
}

/** A run's reply as the factory counts it: `startedAt` in ms, never later than the reply. */
type CountedReply = { run: string; startedAt: number; mark: Mark | null; tries: number };

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): CountedReply[] {
  return replies.flatMap(({ body, createdAt }) => {
    const ending = readTag(body);
    if (ending.kind !== "reply") return [];
    const { run, startedAt, mark, tries } = ending.tag;
    const ms = Date.parse(startedAt);
    return Number.isNaN(ms) ? [] : [{ run, startedAt: Math.min(ms, Date.parse(createdAt)), mark, tries }];
  });
}

/** Whether a run of `task` has replied on the subject without failing. */
export const hasDone = ({ replies }: History, task: string): boolean =>
  replies.some((reply) => {
    const ending = readTag(reply.body);
    return ending.kind === "reply" && ending.tag.task === task && ending.tag.mark !== "failed";
  });

/** Whether `run` has posted a reply, also one saying it failed. */
export const hasReplied = (history: History, run: string): boolean =>
  tagsIn(history).some((tag) => tag.run === run);

/** How old a working comment no run has claimed may be while a run's start may still claim it. */
export const UNCLAIMED_MS = 10 * 60_000;

/** A working comment: its ID, the owner its tag names, when it was posted, and what it says. */
export type WorkingComment = { commentId: number; run: string; createdAt: string; text: string };

/** The App's working comments. */
export const workingComments = ({ replies }: History): WorkingComment[] =>
  replies.flatMap(({ body, commentId, createdAt }) => {
    const ending = readTag(body);
    return ending.kind === "working" && commentId !== undefined
      ? [{ commentId, run: ending.run, createdAt, text: ending.text.trim() }]
      : [];
  });

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run whose replies carry no mark. A ticket from before the tags, with no tag at all, has the App's
 * newest comment as its cutoff, other than a pause or a working comment; without one, or with only
 * marked runs, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const tags = tagsIn(history);
  const unhandled = new Set(tags.filter((tag) => tag.mark).map((tag) => tag.run));
  const starts = tags.filter((tag) => !unhandled.has(tag.run)).map((tag) => tag.startedAt);
  if (!tags.length) {
    const legacy = history.replies.filter((reply) => readTag(reply.body).kind === "none");
    starts.push(...legacy.map((reply) => Date.parse(reply.createdAt)));
  }
  return starts.length ? Math.max(...starts) : undefined;
}

/**
 * How many runs there were since the last human input, or since `humanAt` (in ms) when that is
 * later: each run that replied, failed ones too, with the quiet tries before it. The chain guard's
 * count, but for the tries still at work, which only Actions knows.
 */
export function runsSinceInput(history: History, now: Snapshot, humanAt?: number): number {
  const since = Math.max(lastInputAt(now) ?? -Infinity, humanAt ?? -Infinity);
  const tries = new Map<string, number>();
  for (const tag of tagsIn(history)) {
    if (tag.startedAt > since) tries.set(tag.run, Math.max(tries.get(tag.run) ?? 0, tag.tries));
  }
  return [...tries.values()].reduce((sum, n) => sum + n, 0);
}
