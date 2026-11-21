// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, and whether it failed. The tags in the App's replies are the factory's memory of a
// subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/** One of the App's comments, reviews or review comments. */
export type Reply = { body: string; createdAt: string };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/** A run's tag, as written: `run` names the run and its attempt. */
export type Tag = { run: string; startedAt: string; failed: boolean };

/**
 * The hidden line that ends each of a run's replies. A run that failed, timed out, was cancelled
 * or was stopped by new input marks its tag `failed`: its input stays unhandled.
 */
export const replyTag = (run: string, startedAt: string, { failed = false } = {}): string =>
  `<!-- asf-reply ${run} ${startedAt}${failed ? " failed" : ""} -->`;

/** The hidden line that ends the chain guard's pause: it isn't a run's reply. */
export const PAUSE_TAG = "<!-- asf-paused -->";

/** The hidden line that ends a run's working comment: it isn't a reply. */
export const workingTag = (run: string): string => `<!-- asf-working ${run} -->`;

/** Only the line at the very end of a body is its tag: one quoted or pasted above it isn't. */
const TAIL = /\s*<!-- asf-(?:reply (\S+) (\S+)( failed)?|(paused)|working (\S+)) -->\s*$/;

/** What ends a body: a run's reply tag, the pause's, a run's working comment's, or nothing. */
export type Ending = { text: string; tag?: Tag; pause: boolean; working?: string };

/** Reads the tag that ends a body; `text` is the rest. */
export function readTag(body: string): Ending {
  const match = TAIL.exec(body);
  if (!match) return { text: body, pause: false };
  const [all, run, startedAt, failed, pause, working] = match;
  const text = body.slice(0, body.length - all.length);
  if (pause) return { text, pause: true };
  if (working) return { text, pause: false, working };
  return {
    text,
    tag: { run: run ?? "", startedAt: startedAt ?? "", failed: failed !== undefined },
    pause: false,
  };
}

/** A tag as the factory reads it: `startedAt` in ms, and never later than the reply it ends. */
type Read = { run: string; startedAt: number; failed: boolean };

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): Read[] {
  return replies.flatMap(({ body, createdAt }) => {
    const { tag } = readTag(body);
    const ms = Date.parse(tag?.startedAt ?? "");
    if (!tag || Number.isNaN(ms)) return [];
    return [{ run: tag.run, startedAt: Math.min(ms, Date.parse(createdAt)), failed: tag.failed }];
  });
}

/** Whether `run` has posted a reply, also one saying it failed. */
export const hasReplied = (history: History, run: string): boolean =>
  tagsIn(history).some((tag) => tag.run === run);

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run that replied and didn't fail; a run fails as a whole, also when its agent replied
 * before the failure. A ticket from before the tags, with no tag at all, has the App's newest
 * comment as its cutoff, other than a pause or a working comment; without one, or with only failed
 * runs, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const tags = tagsIn(history);
  const failed = new Set(tags.filter((tag) => tag.failed).map((tag) => tag.run));
  const starts = tags.filter((tag) => !failed.has(tag.run)).map((tag) => tag.startedAt);
  if (!tags.length) {
    const legacy = history.replies.filter((reply) => {
      const { pause, working } = readTag(reply.body);
      return !pause && working === undefined;
    });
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
