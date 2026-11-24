// The agent's outbox: what it writes for End to post, in `.asf/` at the checkout's root, which is
// never committed. The agent holds no token that writes to the ticket tracker
// (docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md), so it writes its replies, its label
// changes, the ticket's new body, a retro's retro tickets and its PR here, and End posts them
// with the App's token.
// runner/action/agent-skills.md tells the agent the format.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitHub } from "./github.ts";
import { commentsOn } from "./router.ts";
import { RETRO_TICKET } from "./labels.ts";
import type { SubjectRef, TargetRepo } from "./subject.ts";
import type { TicketRef, TicketTracker } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";

/** Where a retro ticket goes: the target repo's ticket tracker, or the factory's own. */
export type TicketFolder = "target" | "factory";

/**
 * A retro ticket the agent wrote: a new one with its title, or, with `on`, a comment on the open
 * retro ticket with that key. `n` is its number in its folder.
 */
export type RetroTicket = { folder: TicketFolder; n: number; title?: string; on?: string; body: string };

export type Outbox = {
  /** The retro tickets, by folder and then number: End files them before anything else. */
  tickets: RetroTicket[];
  /** The PR's title and body, from `.asf/pr.md`. */
  pr?: { title: string; body: string };
  /** The replies, in the order the agent numbered them; `thread` for one in that review thread. */
  replies: { body: string; thread?: number }[];
  /** The label changes, in order; `key` names a ticket or PR other than the run's. */
  labels: { action: "add" | "remove"; label: string; key?: string }[];
  /** The ticket's new body, in full. */
  body?: string;
  /** The code review's result, from `.asf/review.md`: each finding and its fix, or none. */
  review?: string;
};

/** A reply's file name in `.asf/replies/`: its number, and the review thread it goes in. */
const REPLY_FILE = /^(\d+)(?:-thread-(\d+))?\.md$/;

/** A retro ticket's file name in `.asf/tickets/<folder>/`. */
const TICKET_FILE = /^(\d+)\.md$/;

/** Where a reply or the PR names a retro ticket of the outbox, before End has filed it. */
const PLACEHOLDER = /\{\{ticket:(\w+)\/(\d+)\}\}/g;

/** A retro ticket's first line, when it adds to an open one. */
const ON_LINE = /^on:\s*(\S+)\s*$/;

/** A line of `.asf/labels`. */
const LABEL_LINE = /^(add|remove) (\S+)(?: on (\S+))?$/;

/** Reads the outbox in `checkout`; an empty one when the agent wrote none. A file it can't read fails. */
export async function readOutbox(checkout: string): Promise<Outbox> {
  const dir = join(checkout, ".asf");
  const outbox: Outbox = { tickets: [], replies: [], labels: [] };

  for (const folder of ["target", "factory"] as const) {
    const ticketsDir = join(dir, "tickets", folder);
    if (!existsSync(ticketsDir)) continue;
    const numbered: RetroTicket[] = [];
    for (const name of await readdir(ticketsDir)) {
      const match = TICKET_FILE.exec(name);
      if (!match) throw new Error(`.asf/tickets/${folder}/${name} isn't a ticket: name it <n>.md.`);
      const [first = "", ...rest] = (await readFile(join(ticketsDir, name), "utf8")).split("\n");
      const body = rest.join("\n").trim();
      const on = ON_LINE.exec(first.trim())?.[1];
      const title = first.replace(/^#+\s*/, "").trim();
      if (on === undefined ? !title : !body) {
        throw new Error(`.asf/tickets/${folder}/${name} needs a title, or on: <key> and a comment.`);
      }
      numbered.push({ folder, n: Number(match[1]), body, ...(on === undefined ? { title } : { on }) });
    }
    outbox.tickets.push(...numbered.sort((a, b) => a.n - b.n));
  }

  const repliesDir = join(dir, "replies");
  if (existsSync(repliesDir)) {
    const numbered = [];
    for (const name of await readdir(repliesDir)) {
      const match = REPLY_FILE.exec(name);
      if (!match)
        throw new Error(`.asf/replies/${name} isn't a reply: name it <n>.md or <n>-thread-<id>.md.`);
      const body = (await readFile(join(repliesDir, name), "utf8")).trim();
      numbered.push({ n: Number(match[1]), name, body, ...(match[2] ? { thread: Number(match[2]) } : {}) });
    }
    numbered.sort((a, b) => a.n - b.n);
    for (const [i, reply] of numbered.entries()) {
      if (i > 0 && numbered[i - 1]?.n === reply.n)
        throw new Error(`Two replies in .asf/replies are numbered ${String(reply.n)}.`);
      if (!reply.body) throw new Error(`.asf/replies/${reply.name} is empty.`);
      outbox.replies.push({
        body: reply.body,
        ...(reply.thread === undefined ? {} : { thread: reply.thread }),
      });
    }
  }

  const labelsFile = join(dir, "labels");
  if (existsSync(labelsFile)) {
    for (const line of (await readFile(labelsFile, "utf8")).split("\n").map((l) => l.trim())) {
      if (!line) continue;
      const match = LABEL_LINE.exec(line);
      if (!match?.[1] || !match[2]) {
        throw new Error(
          `.asf/labels has '${line}': each line is add <label> or remove <label>, then on <key> for another ticket or PR.`,
        );
      }
      outbox.labels.push({
        action: match[1] === "add" ? "add" : "remove",
        label: match[2],
        ...(match[3] ? { key: match[3] } : {}),
      });
    }
  }

  const bodyFile = join(dir, "body.md");
  if (existsSync(bodyFile)) {
    const body = (await readFile(bodyFile, "utf8")).trim();
    if (!body) throw new Error(".asf/body.md is empty.");
    outbox.body = body;
  }

  const pr = await readPrFile(checkout);
  if (pr) outbox.pr = pr;

  const reviewFile = join(dir, "review.md");
  if (existsSync(reviewFile)) {
    const review = (await readFile(reviewFile, "utf8")).trim();
    if (review) outbox.review = review;
  }

  // Every placeholder names a ticket of the outbox, so nothing is filed for a run that fails here.
  const texts = [
    ...outbox.replies.map((r) => r.body),
    outbox.body ?? "",
    outbox.pr?.title ?? "",
    outbox.pr?.body ?? "",
  ];
  for (const [placeholder, folder, n] of texts.flatMap((text) => [...text.matchAll(PLACEHOLDER)])) {
    if (!outbox.tickets.some((t) => t.folder === folder && String(t.n) === n)) {
      throw new Error(`${placeholder} names no ticket in .asf/tickets.`);
    }
  }
  return outbox;
}

/** A ticket tracker, and the repo whose tickets it holds. */
export type TrackerOf = { tracker: TicketTracker; repo: TargetRepo };

/**
 * Posts the outbox on the run's subject. First it files the retro tickets, each with `agent` and
 * `retro`, in the target's default ticket tracker or in `factory`'s, and puts each one's reference
 * in place of its placeholders. Then the body, the label changes and the replies, as a reply ends
 * the run; with `repliesFirst`, the replies go before the rest. With a label of `labelsUnless` on
 * the subject by then, the label changes are left out. A reply in a review thread goes through the
 * git host, the rest through the subject's ticket tracker, and a label change on another ticket or
 * PR through that one's.
 */
export async function postOutbox(
  outbox: Outbox,
  {
    trackers,
    gh,
    subject,
    factory,
    repliesFirst = false,
    labelsUnless = [],
  }: {
    trackers: Trackers;
    gh: GitHub;
    subject: SubjectRef;
    /** The factory's own ticket tracker, for its retro tickets; connected only when there are any. */
    factory: () => Promise<TrackerOf>;
    repliesFirst?: boolean;
    labelsUnless?: readonly string[];
  },
): Promise<{ pr?: { title: string; body: string } }> {
  const ticket = subject;
  const tracker = trackers.of(subject);
  const references = new Map<string, string>();
  const folders: Partial<Record<TicketFolder, TrackerOf>> = {
    target: { tracker: trackers.default(subject.repo), repo: subject.repo },
  };
  for (const retro of outbox.tickets) {
    const where = (folders[retro.folder] ??= await factory());
    let filed: TicketRef;
    if (retro.on === undefined) {
      filed = await where.tracker.create(where.repo, {
        title: retro.title ?? "",
        body: retro.body,
        labels: ["agent", RETRO_TICKET],
      });
    } else {
      filed = { repo: where.repo, key: retro.on };
      await where.tracker.comment(filed, retro.body);
    }
    references.set(`${retro.folder}/${String(retro.n)}`, where.tracker.reference(filed, subject.repo));
  }
  const resolve = (text: string) =>
    text.replaceAll(
      PLACEHOLDER,
      (placeholder, folder: string, n: string) => references.get(`${folder}/${n}`) ?? placeholder,
    );

  const replies = async () => {
    for (const { body: text, thread } of outbox.replies) {
      const body = resolve(text);
      if (thread === undefined) await tracker.comment(ticket, body);
      else await commentsOn(tracker, gh, subject).create(body, thread);
    }
  };
  if (repliesFirst) await replies();
  if (outbox.body !== undefined) await tracker.editBody(ticket, resolve(outbox.body));
  const held =
    outbox.labels.length > 0 &&
    labelsUnless.length > 0 &&
    (await tracker.read(ticket)).labels.find((label) => labelsUnless.includes(label));
  if (held) console.log(`Left the labels as they are: ${held} is on, and its task goes on.`);
  for (const { action, label, key } of held ? [] : outbox.labels) {
    const on = key === undefined ? ticket : { repo: subject.repo, key };
    const where = trackers.of(on);
    if (action === "add") await where.addLabel(on, label);
    else await where.removeLabel(on, label);
  }
  if (!repliesFirst) await replies();
  return outbox.pr ? { pr: { title: resolve(outbox.pr.title), body: resolve(outbox.pr.body) } } : {};
}

/**
 * The PR the agent wrote to `.asf/pr.md` in the checkout: its first line is the title, the rest
 * the body. Undefined when there is none, or its title is empty.
 */
export async function readPrFile(checkout: string): Promise<{ title: string; body: string } | undefined> {
  const file = join(checkout, ".asf/pr.md");
  if (!existsSync(file)) return undefined;
  const [first = "", ...rest] = (await readFile(file, "utf8")).split("\n");
  const title = first.replace(/^#+\s*/, "").trim();
  return title ? { title, body: rest.join("\n").trim() } : undefined;
}
