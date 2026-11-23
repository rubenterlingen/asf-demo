// A ticket's or PR's conversation as a run's prompt shows it, as XML (lib/xml.ts): the body, the
// comments, the reviews and the review threads, in time order. Only the entries of people who may
// direct the factory, and the body and the factory's own replies, come with their text.
import { readTag } from "./reply.ts";
import { element, escapeText, inline } from "./xml.ts";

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

const TAGS = {
  "ticket body": "body",
  "PR body": "body",
  comment: "comment",
  review: "review",
  "review comment": "review_comment",
} as const;

/** An entry as a tag: its text when it is the body, the factory's or from someone who may direct, else only its link. */
function renderEntry(entry: ConversationEntry): string {
  const isBody = entry.kind.endsWith("body");
  const full = isBody || entry.byApp || entry.mayDirect;
  // A reply of the factory's says, from its hidden tag, which task posted it and why it handled no input.
  const ending = entry.byApp ? readTag(entry.body) : undefined;
  const reply = ending?.kind === "reply" ? ending.tag : undefined;
  const attrs = {
    author: entry.author,
    factory: entry.byApp ? true : undefined,
    task: reply?.task ?? undefined,
    mark: reply?.mark ?? undefined,
    // The body is the request whoever wrote it: someone who may direct started the factory on it.
    may_direct: isBody ? undefined : entry.mayDirect,
    ...(entry.kind === "review" ? { state: entry.decision ?? "commented", commit: entry.commit } : {}),
    url: entry.url,
    created: entry.createdAt,
    ...(full ? {} : { omitted: true }),
  };
  if (!full) return element(TAGS[entry.kind], attrs);
  const parts = [
    ...(entry.title === undefined ? [] : [inline("title", entry.title)]),
    escapeText(readTag(entry.body).text.trim()),
  ];
  return element(TAGS[entry.kind], attrs, parts.filter(Boolean).join("\n"));
}

/** The factory's working comments say only that it is at work: they stay out. */
const isWorking = (entry: ConversationEntry): boolean =>
  entry.byApp && readTag(entry.body).kind === "working";

/**
 * The conversation of ticket or PR `key` as one `<conversation>`, under its `number`. Entries come in time order;
 * the comments of a review thread come together, where the thread's first comment falls. The
 * factory's replies come without their hidden tags, with the tag's task and mark as attributes.
 */
export function renderConversation(entries: ConversationEntry[], kind: string, key: string): string {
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
    const text = element(
      "review_thread",
      { id, path, line: line ?? undefined },
      comments.map(renderEntry).join("\n"),
    );
    return [{ at: at(entry), text }];
  });
  // Array.prototype.sort is stable: entries of one moment keep the order they came in.
  const text = blocks
    .sort((a, b) => a.at - b.at)
    .map((block) => block.text)
    .join("\n");
  return element("conversation", { kind, number: key }, text);
}
