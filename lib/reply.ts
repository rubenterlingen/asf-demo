// A reply's hidden tag, written once and never edited: the run that posted the reply and when that
// run started. The tags in the App's replies are the factory's memory of a subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/** One of the App's comments, reviews or review comments. */
export type Reply = { body: string; createdAt: string };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/** A run's tag. `startedAt` is in ms, and never later than the reply it ends. */
type Tag = { run: string; startedAt: number };

/** The hidden line that ends each of a run's replies; `run` names the run and its attempt. */
export const replyTag = (run: string, startedAt: string): string => `<!-- asf-reply ${run} ${startedAt} -->`;

/** Only the line at the very end of a reply is its tag: one quoted or pasted above it isn't. */
const TAG = /<!-- asf-reply (\S+) (\S+) -->\s*$/;

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): Tag[] {
  return replies.flatMap(({ body, createdAt }) => {
    const [, run = "", startedAt = ""] = TAG.exec(body) ?? [];
    const ms = Date.parse(startedAt);
    return run && !Number.isNaN(ms) ? [{ run, startedAt: Math.min(ms, Date.parse(createdAt)) }] : [];
  });
}

/** Whether `run` has posted a reply. */
export const hasReplied = (history: History, run: string): boolean =>
  tagsIn(history).some((tag) => tag.run === run);

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run that replied. Without a tagged reply, as on a ticket from before the tags, it is
 * the App's newest comment; without any, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const starts = tagsIn(history).map((tag) => tag.startedAt);
  if (!starts.length) starts.push(...history.replies.map((reply) => Date.parse(reply.createdAt)));
  return starts.length ? Math.max(...starts) : undefined;
}

/** How many runs replied that started after the last human input: the chain guard's count. */
export function runsSinceInput(history: History, now: Snapshot): number {
  const since = lastInputAt(now) ?? -Infinity;
  return new Set(
    tagsIn(history)
      .filter((tag) => tag.startedAt > since)
      .map((tag) => tag.run),
  ).size;
}
