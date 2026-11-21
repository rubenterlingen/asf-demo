// A conversation on one ticket or PR, end to end: people comment, label and push through the
// webhook receiver, the router starts runs, and each run's job runs its real workflow with a fake
// agent. The conversation keeps what a person sees on the GitHub page after each thing that
// happens: matchSnapshot() compares that with test/snapshots/<name>.txt, and `npm run
// test:snapshots` rewrites them.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { receive, type ReceiverConfig } from "../../lib/receiver.ts";
import { readTag } from "../../lib/reply.ts";
import type { Scenario } from "./fake-claude.ts";
import { APP_KEYS, ASF_REPO, CLIENT_ID, INSTALLATION_ID, type Comment } from "./fake-github.ts";
import { REPO, type Payload, type World } from "./world.ts";

const SECRET = "conversation-secret";
const SNAPSHOTS = resolve(import.meta.dirname, "../snapshots");

/** What the fake agent does in each run of a task, in order; a run past the list does nothing. */
export type Agents = Partial<Record<string, Scenario[]>>;

export class Conversation {
  private readonly world: World;
  private readonly number: number;
  private readonly config: ReceiverConfig;
  private readonly frames: string[] = [];
  private dispatched = 0;
  private labeled = 0;

  /** A conversation on subject `number`, which the test has added to the fake. */
  constructor(world: World, number: number) {
    this.world = world;
    this.number = number;
    this.config = {
      secret: SECRET,
      clientId: CLIENT_ID,
      privateKey: APP_KEYS.privateKey,
      asfRepo: ASF_REPO,
      apiUrl: world.gh.url,
    };
  }

  /** `login` comments, and GitHub sends the webhook. */
  async comment(login: string, body: string): Promise<void> {
    const comment = this.world.gh.comment(this.number, login, body);
    await this.deliver("issue_comment", login, {
      action: "created",
      issue: { number: this.number, ...(this.isPr ? { pull_request: {} } : {}) },
      comment: { id: comment.id },
    });
    this.frame(`${login} comments`);
  }

  /** `login` adds a label, and GitHub sends the webhook. */
  async label(login: string, label: string): Promise<void> {
    this.world.gh.subject(this.number).labels.push(label);
    await this.deliver(this.isPr ? "pull_request" : "issues", login, {
      action: "labeled",
      ...this.ref,
      label: { name: label },
    });
    this.frame(`${login} adds ${label}`);
  }

  /** `login` pushes to the PR's branch, and GitHub sends the webhook. */
  async push(login: string): Promise<void> {
    this.world.gh.push(this.world.gh.subject(this.number).headRef ?? "", login);
    await this.deliver("pull_request", login, { action: "synchronize", ...this.ref });
    this.frame(`${login} pushes`);
  }

  /** `login` merges the PR, or closes it without merging, and GitHub sends the webhook. */
  async close(login: string, { merge = true } = {}): Promise<void> {
    this.world.gh.subject(this.number).state = merge ? "MERGED" : "CLOSED";
    await this.deliver("pull_request", login, { action: "closed", ...this.ref });
    this.frame(`${login} ${merge ? "merges" : "closes"} the PR`);
  }

  /**
   * Routes what is waiting for the router and runs what it started, until nothing is left: the
   * App's own label events, the receiver's and the cleanups' dispatches, and the runs Actions queued.
   * The page is kept while each run works, and once all is done.
   */
  async settle(agents: Agents = {}): Promise<void> {
    const { gh } = this.world;
    for (;;) {
      const event = gh.labelEvents[this.labeled];
      if (event) {
        this.labeled++;
        await this.world.route({
          number: event.number,
          event: gh.subject(event.number).kind === "pr" ? "pull_request" : "issues",
          action: event.action,
          label: event.label,
          actor: event.actor,
        });
        continue;
      }
      const dispatch = gh.dispatches[this.dispatched];
      if (dispatch) {
        this.dispatched++;
        await this.world.route(dispatch.client_payload as unknown as Payload);
        continue;
      }
      const run = gh.workflowRuns.find((r) => r.status === "queued");
      if (!run) break;
      run.status = "in_progress";
      const task = run.workflow.replace(/\.yml$/, "");
      const tryNumber = Number(run.inputs.try ?? 1);
      const job = this.world.job({
        number: Number(run.inputs.number),
        workflow: task,
        runId: String(run.id),
        try: tryNumber,
        claude: agents[task]?.shift() ?? {},
      });
      await job.begin();
      this.frame(`while ${task} works${tryNumber > 1 ? ` (try ${String(tryNumber)})` : ""}`);
      await job.run();
      await job.end();
      run.status = "completed";
      // The run's group lets its waiting run go.
      for (const next of gh.workflowRuns.filter((r) => r.group === run.group && r.status === "pending"))
        next.status = "queued";
    }
    this.frame("when the runs are over");
  }

  /** Keeps the page as it is now, under `caption`. */
  frame(caption: string): void {
    this.frames.push(`## ${caption}\n\n${this.render()}`);
  }

  /** Every page kept so far, in order. */
  get timeline(): string {
    return this.frames.join("\n");
  }

  /** The subject as its GitHub page shows it: labels, 👀, then each comment and review in order. */
  private render(): string {
    const subject = this.world.gh.subject(this.number);
    const eyes = (reactions: Comment["reactions"]) =>
      reactions.some((r) => r.content === "EYES") ? ["  👀"] : [];
    const text = (body: string) =>
      readTag(body)
        .text.trim()
        .split("\n")
        .map((line) => `  ${line}`.trimEnd());
    const items = [
      ...subject.comments.map((c) => ({
        at: c.createdAt,
        lines: [`${c.author}:`, ...text(c.body), ...eyes(c.reactions)],
      })),
      ...subject.reviews.map((r) => ({
        at: r.createdAt,
        lines: [
          `${r.author} reviewed${r.event ? ` (${r.event})` : ""}:`,
          ...text(r.body),
          ...r.comments.map(
            (c) => `  > ${c.path ?? ""}:${String(c.line ?? "")}: ${readTag(c.body).text.trim()}`,
          ),
          ...eyes(r.reactions),
        ],
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const state = { OPEN: "", CLOSED: " (closed)", MERGED: " (merged)" }[subject.state];
    const title = this.isPr
      ? `PR #${String(this.number)} from ${subject.headRef ?? ""}${state}`
      : `Ticket #${String(this.number)}`;
    return [
      `${title}${eyes(subject.reactions).length ? " 👀" : ""}`,
      `Labels: ${subject.labels.length ? subject.labels.join(", ") : "none"}`,
      "",
      ...items.flatMap((item) => [...item.lines, ""]),
    ].join("\n");
  }

  private get isPr(): boolean {
    return this.world.gh.subject(this.number).kind === "pr";
  }

  private get ref(): Record<string, unknown> {
    return this.isPr ? { pull_request: { number: this.number } } : { issue: { number: this.number } };
  }

  private async deliver(event: string, login: string, payload: object): Promise<void> {
    const body = JSON.stringify({
      repository: { full_name: REPO },
      installation: { id: INSTALLATION_ID },
      sender: { login },
      ...payload,
    });
    const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    const request = new Request("https://asf.example/api/github", {
      method: "POST",
      headers: { "x-github-event": event, "x-hub-signature-256": signature },
      body,
    });
    assert.equal((await receive(request, this.config)).status, 200);
  }
}

/** Compares `text` with test/snapshots/<name>.txt; UPDATE_SNAPSHOTS=1 writes it instead. */
export function matchSnapshot(name: string, text: string): void {
  const file = join(SNAPSHOTS, `${name}.txt`);
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(file, text);
    return;
  }
  assert.ok(existsSync(file), `No snapshot ${name}.txt: run npm run test:snapshots to write it.`);
  assert.equal(text, readFileSync(file, "utf8"), `${name}.txt differs: npm run test:snapshots rewrites it.`);
}
