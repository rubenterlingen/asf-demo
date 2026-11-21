// A reply's hidden tag, written once and never edited: the run that posted the reply and when that
// run started. The tags in the App's replies are the factory's memory of a subject.
import { lastInputAt, type Snapshot } from "./input.ts";

export type Tag = { runId: string; startedAt: string };

/** The hidden line that ends each of a run's replies. */
export const replyTag = (runId: string, startedAt: string): string =>
  `<!-- asf-reply ${runId} ${startedAt} -->`;

const PATTERN = /<!-- asf-reply (\S+) (\S+) -->/g;

/** The tags in the App's replies; a tag without a readable start time doesn't count. */
export function tagsIn(replies: string[]): Tag[] {
  return replies.flatMap((body) =>
    [...body.matchAll(PATTERN)]
      .map(([, runId = "", startedAt = ""]) => ({ runId, startedAt }))
      .filter((tag) => !Number.isNaN(Date.parse(tag.startedAt))),
  );
}

/** Whether run `runId` has posted a reply: its work is over. */
export const hasReplied = (replies: string[], runId: string): boolean =>
  tagsIn(replies).some((tag) => tag.runId === runId);

/**
 * When the latest run that replied started, in ms: human input last changed before then is
 * handled. Undefined when no reply is left, so nothing is handled.
 */
export function handledBefore(replies: string[]): number | undefined {
  const starts = tagsIn(replies).map((tag) => Date.parse(tag.startedAt));
  return starts.length ? Math.max(...starts) : undefined;
}

/** How many runs replied that started after the last human input: the chain guard's count. */
export function runsSinceInput(replies: string[], now: Snapshot): number {
  const since = lastInputAt(now) ?? -Infinity;
  const runs = new Set(
    tagsIn(replies)
      .filter((tag) => Date.parse(tag.startedAt) > since)
      .map((tag) => tag.runId),
  );
  return runs.size;
}
