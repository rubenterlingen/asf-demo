// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, and whether it failed or handed its input on. The tags in the App's replies are the
// factory's memory of a subject.
import { lastInputAt, type Snapshot } from "./input.ts";

/**
 * One of the App's comments, reviews or review comments; `commentId` only for a comment. Only a
 * body that ends with a tag is a run's reply: a review's body is, its inline findings aren't.
 */
export type Reply = { body: string; createdAt: string; commentId?: number };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/** A run's tag, as written: `run` names the run and its attempt. */
export type Tag = { run: string; startedAt: string; failed: boolean; handoff: boolean };

/**
 * The hidden line that ends each of a run's replies. Two marks leave the run's input unhandled: a
 * run that failed, timed out or was cancelled by hand marks its tag `failed`; triage marks it
 * `handoff` when it hands the input to a comment response. A run stopped by new input posts no
 * reply at all.
 */
export const replyTag = (run: string, startedAt: string, { failed = false, handoff = false } = {}): string =>
  `<!-- asf-reply ${run} ${startedAt}${failed ? " failed" : handoff ? " handoff" : ""} -->`;

/** The hidden line that ends the chain guard's pause: it isn't a run's reply. */
export const PAUSE_TAG = "<!-- asf-paused -->";

/** The hidden line that ends a run's working comment: it isn't a reply. */
export const workingTag = (run: string): string => `<!-- asf-working ${run} -->`;

/** Only the line at the very end of a body is its tag: one quoted or pasted above it isn't. */
const TAIL = /\s*<!-- asf-(?:reply (\S+) (\S+)(?: (failed|handoff))?|(paused)|working (\S+)) -->\s*$/;

/** What ends a body, and `text`, the rest of it. */
export type Ending = { text: string } & (
  { kind: "reply"; tag: Tag } | { kind: "pause" } | { kind: "working"; run: string } | { kind: "none" }
);

/** Reads the tag that ends a body: a run's reply tag, the pause's, a working comment's, or none. */
export function readTag(body: string): Ending {
  const match = TAIL.exec(body);
  if (!match) return { text: body, kind: "none" };
  const [all, run = "", startedAt = "", mark, pause, working] = match;
  const text = body.slice(0, body.length - all.length);
  if (pause) return { text, kind: "pause" };
  if (working) return { text, kind: "working", run: working };
  return {
    text,
    kind: "reply",
    tag: { run, startedAt, failed: mark === "failed", handoff: mark === "handoff" },
  };
}

/**
 * A run's reply as the factory counts it: `startedAt` in ms, never later than the reply;
 * `unhandled` when its tag says it failed or handed its input on.
 */
type CountedReply = { run: string; startedAt: number; unhandled: boolean };

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): CountedReply[] {
  return replies.flatMap(({ body, createdAt }) => {
    const ending = readTag(body);
    if (ending.kind !== "reply") return [];
    const { run, startedAt, failed, handoff } = ending.tag;
    const ms = Date.parse(startedAt);
    const unhandled = failed || handoff;
    return Number.isNaN(ms) ? [] : [{ run, startedAt: Math.min(ms, Date.parse(createdAt)), unhandled }];
  });
}

/** Whether `run` has posted a reply, also one saying it failed. */
export const hasReplied = (history: History, run: string): boolean =>
  tagsIn(history).some((tag) => tag.run === run);

/** The App's working comments: the comment's ID and the run that posted it. */
export const workingComments = ({ replies }: History): { commentId: number; run: string }[] =>
  replies.flatMap(({ body, commentId }) => {
    const ending = readTag(body);
    return ending.kind === "working" && commentId !== undefined ? [{ commentId, run: ending.run }] : [];
  });

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run that replied and neither failed nor handed its input on; a run fails as a whole,
 * also when its agent replied before the failure. A ticket from before the tags, with no tag at
 * all, has the App's newest comment as its cutoff, other than a pause or a working comment;
 * without one, or with only failed runs, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const tags = tagsIn(history);
  const unhandled = new Set(tags.filter((tag) => tag.unhandled).map((tag) => tag.run));
  const starts = tags.filter((tag) => !unhandled.has(tag.run)).map((tag) => tag.startedAt);
  if (!tags.length) {
    const legacy = history.replies.filter((reply) => readTag(reply.body).kind === "none");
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
