// The agent's outbox: what it writes for End to post, in `.asf/` at the checkout's root, which is
// never committed. The agent holds no token that writes to the ticket tracker
// (docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md), so it writes its replies, its label
// changes, the ticket's new body and its PR here, and End posts them with the App's token.
// runner/action/agent-skills.md tells the agent the format.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitHub } from "./github.ts";
import type { SubjectRef } from "./subject.ts";
import { ticketRef, type TicketTracker } from "./tracker.ts";

export type Outbox = {
  /** The replies, in the order the agent numbered them; `thread` for one in that review thread. */
  replies: { body: string; thread?: number }[];
  /** The label changes, in order; `key` names a ticket or PR other than the run's. */
  labels: { action: "add" | "remove"; label: string; key?: string }[];
  /** The ticket's new body, in full. */
  body?: string;
};

/** A reply's file name in `.asf/replies/`: its number, and the review thread it goes in. */
const REPLY_FILE = /^(\d+)(?:-thread-(\d+))?\.md$/;

/** A line of `.asf/labels`. */
const LABEL_LINE = /^(add|remove) (\S+)(?: on (\S+))?$/;

/** Reads the outbox in `checkout`; an empty one when the agent wrote none. A file it can't read fails. */
export async function readOutbox(checkout: string): Promise<Outbox> {
  const dir = join(checkout, ".asf");
  const outbox: Outbox = { replies: [], labels: [] };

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
  return outbox;
}

/**
 * Posts the outbox on the run's subject: the body, then the label changes, then the replies, as
 * a reply ends the run; with `repliesFirst`, the replies go before the rest. With a label of
 * `labelsUnless` on the subject by then, the label changes are left out. A reply in a review
 * thread goes through the git host, the rest through the ticket tracker.
 */
export async function postOutbox(
  outbox: Outbox,
  {
    tracker,
    gh,
    subject,
    repliesFirst = false,
    labelsUnless = [],
  }: {
    tracker: TicketTracker;
    gh: GitHub;
    subject: SubjectRef;
    repliesFirst?: boolean;
    labelsUnless?: readonly string[];
  },
): Promise<void> {
  const ticket = ticketRef(subject);
  const replies = async () => {
    for (const { body, thread } of outbox.replies) {
      if (thread === undefined) await tracker.comment(ticket, body);
      else await gh.createComment(subject, body, thread);
    }
  };
  if (repliesFirst) await replies();
  if (outbox.body !== undefined) await tracker.editBody(ticket, outbox.body);
  const held =
    outbox.labels.length > 0 &&
    labelsUnless.length > 0 &&
    (await tracker.read(ticket)).labels.find((label) => labelsUnless.includes(label));
  if (held) console.log(`Left the labels as they are: ${held} is on, and its task goes on.`);
  for (const { action, label, key } of held ? [] : outbox.labels) {
    const on = key === undefined ? ticket : { repo: subject.repo, key };
    if (action === "add") await tracker.addLabel(on, label);
    else await tracker.removeLabel(on, label);
  }
  if (!repliesFirst) await replies();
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
