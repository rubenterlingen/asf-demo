// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, a mark when the reply handled no input, the run's task, and its tries. The tags in
// the App's replies are the factory's memory of a subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/**
 * Why a reply leaves the run's input unhandled: the run failed, timed out or was cancelled by
 * hand; triage, a task the factory no longer has, handed the input to a comment response; or the
 * task answers no input, as review.
 * A reply without a mark handled the input its run saw.
 */
const MARKS = ["failed", "handoff", "answers-no-input"] as const;
export type Mark = (typeof MARKS)[number];

/**
 * One of the App's comments, reviews or review comments; `commentId` for a comment or a review
 * comment, and `thread` for a review comment: its review thread, by the thread's first comment.
 * Only a body that ends with a tag is a run's reply: a review's body is, its inline findings
 * aren't, and an answer in a thread is.
 */
export type Reply = { body: string; createdAt: string; commentId?: number; thread?: number };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/**
 * A run's tag, as written: `run` names the run and its attempt; `task` is null in a tag from before
 * tags named it; `tries` counts the quiet tries before this run, and the run itself.
 */
export type Tag = { run: string; startedAt: string; mark: Mark | null; task: string | null; tries: number };

/** The hidden line that ends each of a run's replies. A run stopped by new input posts no reply at all. */
export const replyTag = ({ run, startedAt, mark, task, tries }: Tag): string =>
  `<!-- factory-reply ${run} ${startedAt}${mark ? ` ${mark}` : ""}${task ? ` task=${task}` : ""}${tries > 1 ? ` tries=${String(tries)}` : ""} -->`;

/** The hidden line that ends the chain guard's pause: it isn't a run's reply. */
export const PAUSE_TAG = "<!-- factory-paused -->";

/**
 * The hidden line that ends a working comment, naming the run that owns it (lib/runs.ts
 * ownerName) and its task: it isn't a reply. A subject has one per run at work, and a run that
 * replaces another, or tries again, takes over its comment. The task tells the router what a run
 * that hasn't claimed its comment yet is starting; a tag from before tags named it has none.
 */
export const workingTag = (run: string, task?: string): string =>
  `<!-- factory-working ${run}${task ? ` task=${task}` : ""} -->`;

/** The owner of a working comment whose run Actions hasn't named yet: no run ID looks like it. */
export const UNCLAIMED = "(unclaimed)";

/** What a run's working comment adds when new input waits for the run to end. */
export const WAITS_LINE = "Then I'll read your new comment.";

/**
 * A working comment's body: what the factory is doing (lib/tasks.ts workingText), with WAITS_LINE
 * when input `waits` for the run, and the run that owns it and its task.
 */
export const workingBody = (
  text: string,
  run: string,
  { task, waits = false }: { task: string; waits?: boolean },
): string => `${text}${waits ? ` ${WAITS_LINE}` : ""}\n\n${workingTag(run, task)}`;

/** Only the line at the very end of a body is its tag: one quoted or pasted above it isn't. */
const TAIL = new RegExp(
  String.raw`\s*<!-- factory-(?:reply (\S+) (\S+)(?: (${MARKS.join("|")}))?(?: task=(\S+))?(?: tries=(\d+))?|(paused)|working (\S+)(?: task=(\S+))?) -->\s*$`,
);

/** What ends a body, and `text`, the rest of it. */
export type Ending = { text: string } & (
  | { kind: "reply"; tag: Tag }
  | { kind: "pause" }
  | { kind: "working"; run: string; task: string | null }
  | { kind: "none" }
);

/** Reads the tag that ends a body: a run's reply tag, the pause's, a working comment's, or none. */
export function readTag(body: string): Ending {
  const match = TAIL.exec(body);
  if (!match) return { text: body, kind: "none" };
  const [all, run = "", startedAt = "", mark, task, tries, pause, working, workingTask] = match;
  const text = body.slice(0, body.length - all.length);
  if (pause) return { text, kind: "pause" };
  if (working) return { text, kind: "working", run: working, task: workingTask ?? null };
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

/** Whether any attempt of the run with ID `id` has posted a reply, also one saying it failed. */
export const hasAnyAttemptReplied = (history: History, id: number): boolean =>
  tagsIn(history).some((tag) => tag.run.split("-")[0] === String(id));

/** How old a working comment no run has claimed may be while a run's start may still claim it. */
const UNCLAIMED_MS = 10 * 60_000;

/**
 * A working comment: its ID, the owner and the task its tag names (null in a tag from before tags
 * named it), and when it was posted; `thread` for one in a review thread, by the thread's first
 * comment.
 */
export type WorkingComment = {
  commentId: number;
  run: string;
  task: string | null;
  createdAt: string;
  thread?: number;
};

/**
 * Whether no run has claimed a working comment yet, and it is young enough, by `readAt`, for a
 * run's start still to claim it: it stands for a run that is starting.
 */
export const isYoungUnclaimed = (comment: WorkingComment, readAt: string): boolean =>
  comment.run === UNCLAIMED && Date.parse(readAt) - Date.parse(comment.createdAt) <= UNCLAIMED_MS;

/**
 * A comment by its kind and ID: GitHub numbers the comments on a subject and the review comments
 * apart, so one ID can name one of each.
 */
export type CommentRef = { id: number; review: boolean };

/** A comment ref as a run's inputs and run-name write it: its ID, after `r` for a review comment. */
export const refText = (ref: CommentRef): string => `${ref.review ? "r" : ""}${String(ref.id)}`;

/** Reads a comment ref as refText writes it; undefined for anything else. */
export function parseRef(text: string): CommentRef | undefined {
  const [, prefix, digits] = /^(r?)(\d+)$/.exec(text) ?? [];
  const id = Number(digits);
  return id ? { id, review: prefix === "r" } : undefined;
}

/** A working comment's ref: one in a review thread is a review comment. */
export const refOf = (comment: WorkingComment): CommentRef => ({
  id: comment.commentId,
  review: comment.thread !== undefined,
});

/** Whether two refs name the same comment; an undefined one names none. */
export const sameRef = (a: CommentRef | undefined, b: CommentRef | undefined): boolean =>
  b !== undefined && a?.id === b.id && a.review === b.review;

/** The App's working comments, on the subject and in its review threads. */
export const workingComments = ({ replies }: History): WorkingComment[] =>
  replies.flatMap(({ body, commentId, createdAt, thread }) => {
    const ending = readTag(body);
    return ending.kind === "working" && commentId !== undefined
      ? [
          {
            commentId,
            run: ending.run,
            task: ending.task,
            createdAt,
            ...(thread === undefined ? {} : { thread }),
          },
        ]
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
