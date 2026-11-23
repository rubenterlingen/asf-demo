// A ticket's or PR's conversation as a run's prompt shows it: the body, the comments, the reviews and
// the review threads, in time order. Text from someone who may not direct the factory stays out of it.
import { readTag } from "./reply.ts";

export type ConversationEntry = {
  kind: "ticket body" | "PR body" | "comment" | "review" | "review comment";
  /** The author's login; `ghost` for an account that is gone. */
  author: string;
  /** One of the factory's own: a reply, which keeps its text. */
  byApp: boolean;
  mayDirect: boolean;
  createdAt: string;
  url: string;
  body: string;
  /** The body's: the ticket's or PR's title. */
  title?: string;
  /** A review's: what it decided, and the commit it covers. */
  decision?: string;
  commit?: string;
  /** A review comment's: its review thread, by the thread's first comment. */
  thread?: { id: number; path: string; line: number | null };
};

/** What heads an entry: its kind, with a review's decision and commit. */
const label = (entry: ConversationEntry): string =>
  `${entry.kind}${entry.decision ? ` (${entry.decision})` : ""}${entry.commit ? ` on ${entry.commit.slice(0, 7)}` : ""}`;

/** An entry as the prompt shows it: its full text when it came from the body, the factory or someone who may direct, else a link. */
function renderEntry(entry: ConversationEntry): string {
  const { author, url } = entry;
  const full = entry.kind.endsWith("body") || entry.byApp || entry.mayDirect;
  if (!full) return `${label(entry)} by @${author} (may not direct): ${url}`;
  const role = entry.byApp ? "the factory" : entry.mayDirect ? "may direct" : "may not direct";
  const head = `--- ${label(entry)} by @${author} (${role}), ${entry.createdAt}, ${url}`;
  const title = entry.title === undefined ? "" : `\nTitle: ${entry.title}`;
  return `${head}${title}\n\n${readTag(entry.body).text.trim() || "(empty)"}`;
}

/** The factory's working comments say only that it is at work: they stay out. */
const isWorking = (entry: ConversationEntry): boolean =>
  entry.byApp && readTag(entry.body).kind === "working";

/**
 * The conversation as one fenced block labelled as human input. Entries come in time order; the
 * comments of a review thread come together, where the thread's first comment falls. The factory's
 * replies come without their hidden tags.
 */
export function renderConversation(entries: ConversationEntry[]): string {
  const shown = entries.filter((entry) => !isWorking(entry));
  const at = (entry: ConversationEntry) => Date.parse(entry.createdAt);
  const threads = new Map<number, ConversationEntry[]>();
  for (const entry of shown) {
    if (entry.thread) threads.set(entry.thread.id, [...(threads.get(entry.thread.id) ?? []), entry]);
  }
  const blocks = shown.flatMap((entry) => {
    if (!entry.thread) return [{ at: at(entry), text: renderEntry(entry) }];
    const comments = (threads.get(entry.thread.id) ?? []).sort((a, b) => at(a) - at(b));
    if (comments[0] !== entry) return [];
    const { id, path, line } = entry.thread;
    const where = line === null ? path : `${path}:${String(line)}`;
    const text = [`Review thread ${String(id)} on ${where}`, ...comments.map(renderEntry)].join("\n\n");
    return [{ at: at(entry), text }];
  });
  // Array.prototype.sort is stable: entries of one moment keep the order they came in.
  const text = blocks
    .sort((a, b) => a.at - b.at)
    .map((block) => block.text)
    .join("\n\n");
  // A fence longer than any run of backticks inside, so a quoted code block can't end it.
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}human-input\n${text}\n${fence}`;
}
