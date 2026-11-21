// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, and whether it failed. The tags in the App's replies are the factory's memory of a
// subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/** One of the App's comments, reviews or review comments. */
export type Reply = { body: string; createdAt: string };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/** A run's tag. `startedAt` is in ms, and never later than the reply it ends. */
type Tag = { run: string; startedAt: number; failed: boolean };

/**
 * The hidden line that ends each of a run's replies; `run` names the run and its attempt. A run
 * that failed, timed out or was cancelled marks its tag as failed: its input stays unhandled.
 */
export const replyTag = (run: string, startedAt: string, failed = false): string =>
  `<!-- asf-reply ${run} ${startedAt}${failed ? " failed" : ""} -->`;

/** Only the line at the very end of a reply is its tag: one quoted or pasted above it isn't. */
const TAG = /<!-- asf-reply (\S+) (\S+)( failed)? -->\s*$/;

/** The hidden line that ends the chain guard's pause: it isn't a run's reply. */
export const PAUSE_TAG = "<!-- asf-paused -->";

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): Tag[] {
  return replies.flatMap(({ body, createdAt }) => {
    const [, run = "", startedAt = "", failed] = TAG.exec(body) ?? [];
    const ms = Date.parse(startedAt);
    if (!run || Number.isNaN(ms)) return [];
    return [{ run, startedAt: Math.min(ms, Date.parse(createdAt)), failed: failed !== undefined }];
  });
}

/** Whether `run` has posted a reply, also one saying it failed. */
export const hasReplied = (history: History, run: string): boolean =>
  tagsIn(history).some((tag) => tag.run === run);

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run that replied and didn't fail; a run fails as a whole, also when its agent replied
 * before the failure. Without such a run, the App's newest untagged comment is the cutoff, as on a
 * ticket from before the tags; without any, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const tags = tagsIn(history);
  const failed = new Set(tags.filter((tag) => tag.failed).map((tag) => tag.run));
  const starts = tags.filter((tag) => !failed.has(tag.run)).map((tag) => tag.startedAt);
  if (!starts.length) {
    const legacy = history.replies.filter(
      (reply) => !TAG.test(reply.body) && !reply.body.includes(PAUSE_TAG),
    );
    starts.push(...legacy.map((reply) => Date.parse(reply.createdAt)));
  }
  return starts.length ? Math.max(...starts) : undefined;
}

/** How many runs replied, failed ones too, that started after the last human input: the chain guard's count. */
export function runsSinceInput(history: History, now: Snapshot): number {
  const since = lastInputAt(now) ?? -Infinity;
  return new Set(
    tagsIn(history)
      .filter((tag) => tag.startedAt > since)
      .map((tag) => tag.run),
  ).size;
}
