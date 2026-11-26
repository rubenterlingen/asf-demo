// The agent's outbox: what it writes for End to post, in `.asf/` at the checkout's root, which is
// never committed. A task whose prompt still writes one (`outbox` in lib/tasks.ts) writes its
// replies here, and End posts them with the App's token; the other tasks write through the ASF
// tools (lib/tools/). runner/action/agent-skills.md tells the agent the format.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SubjectRef } from "./subject.ts";
import type { Trackers } from "./trackers.ts";

export type Outbox = {
  /** The replies, in the order the agent numbered them. */
  replies: { body: string }[];
};

/** A reply's file name in `.asf/replies/`: its number. */
const REPLY_FILE = /^(\d+)\.md$/;

/** Reads the outbox in `checkout`; an empty one when the agent wrote none. A file it can't read fails. */
export async function readOutbox(checkout: string): Promise<Outbox> {
  const outbox: Outbox = { replies: [] };
  const repliesDir = join(checkout, ".asf", "replies");
  if (!existsSync(repliesDir)) return outbox;
  const numbered = [];
  for (const name of await readdir(repliesDir)) {
    const match = REPLY_FILE.exec(name);
    if (!match) throw new Error(`.asf/replies/${name} isn't a reply: name it <n>.md.`);
    const body = (await readFile(join(repliesDir, name), "utf8")).trim();
    numbered.push({ n: Number(match[1]), name, body });
  }
  numbered.sort((a, b) => a.n - b.n);
  for (const [i, reply] of numbered.entries()) {
    if (i > 0 && numbered[i - 1]?.n === reply.n)
      throw new Error(`Two replies in .asf/replies are numbered ${String(reply.n)}.`);
    if (!reply.body) throw new Error(`.asf/replies/${reply.name} is empty.`);
    outbox.replies.push({ body: reply.body });
  }
  return outbox;
}

/** Posts the outbox's replies on the run's subject, through its ticket tracker. */
export async function postOutbox(
  outbox: Outbox,
  { trackers, subject }: { trackers: Trackers; subject: SubjectRef },
): Promise<void> {
  const tracker = trackers.of(subject);
  for (const { body } of outbox.replies) await tracker.comment(subject, body);
}
