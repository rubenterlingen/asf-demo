// A conversation on a ticket or PR, end to end: people comment and label through the webhook
// receiver, the router starts runs, and each run's job runs its real workflow with a fake agent.
// render() writes what a person sees on the GitHub page; matchSnapshot() compares it with
// test/snapshots/<name>.txt. `npm run test:snapshots` rewrites them.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { receive, type ReceiverConfig } from "../../lib/receiver.ts";
import { readTag } from "../../lib/reply.ts";
import type { Scenario } from "./fake-claude.ts";
import { APP_KEYS, ASF_REPO, BOT_LOGIN, CLIENT_ID, INSTALLATION_ID, type Comment } from "./fake-github.ts";
import { REPO, type Payload, type World } from "./world.ts";

const SECRET = "conversation-secret";
const SNAPSHOTS = resolve(import.meta.dirname, "../snapshots");

/** What the fake agent does in each run of a task, in order; a run past the list does nothing. */
export type Agents = Partial<Record<string, Scenario[]>>;

export class Conversation {
  private readonly world: World;
  private readonly config: ReceiverConfig;
  private dispatched = 0;
  private labeled = 0;

  constructor(world: World) {
    this.world = world;
    this.config = {
      secret: SECRET,
      clientId: CLIENT_ID,
      privateKey: APP_KEYS.privateKey,
      asfRepo: ASF_REPO,
      apiUrl: world.gh.url,
    };
  }

  /** `login` comments on the subject, and GitHub sends the webhook. */
  async comment(number: number, login: string, body: string): Promise<void> {
    const comment = this.world.gh.comment(number, login, body);
    const pr = this.world.gh.subject(number).kind === "pr";
    await this.deliver("issue_comment", login, {
      action: "created",
      issue: { number, ...(pr ? { pull_request: {} } : {}) },
      comment: { id: comment.id },
    });
  }

  /** `login` adds a label, and GitHub sends the webhook. */
  async label(number: number, login: string, label: string): Promise<void> {
    this.world.gh.subject(number).labels.push(label);
    await this.deliver(this.issuesOrPr(number), login, {
      action: "labeled",
      ...this.ref(number),
      label: { name: label },
    });
  }

  /** `login` pushes to the PR's branch, and GitHub sends the webhook. */
  async push(number: number, login: string): Promise<void> {
    this.world.gh.push(this.world.gh.subject(number).headRef ?? "", login);
    await this.deliver("pull_request", login, { action: "synchronize", ...this.ref(number) });
  }

  /**
   * Routes what is waiting for the router and runs what it started, until nothing is left: the
   * App's own label events, the receiver's and the cleanups' dispatches, and the runs Actions queued.
   */
  async settle(agents: Agents = {}): Promise<void> {
    const { gh } = this.world;
    for (;;) {
      const event = gh.labelEvents[this.labeled];
      if (event) {
        this.labeled++;
        const pr = gh.subject(event.number).kind === "pr";
        await this.world.route({
          number: event.number,
          event: pr ? "pull_request" : "issues",
          action: "labeled",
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
      if (!run) return;
      run.status = "in_progress";
      const task = run.workflow.replace(/\.yml$/, "");
      await this.world
        .job({
          number: Number(run.inputs.number),
          workflow: task,
          runId: String(run.id),
          try: Number(run.inputs.try ?? 1),
          claude: agents[task]?.shift() ?? {},
        })
        .all();
      // The run's group lets its waiting run go.
      for (const next of gh.workflowRuns.filter((r) => r.group === run.group && r.status === "pending"))
        next.status = "queued";
    }
  }

  /** The subject as its GitHub page shows it: labels, 👀, then each comment and review in order. */
  render(number: number): string {
    const subject = this.world.gh.subject(number);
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
          ...r.comments.flatMap((c) => [`  > on a line: ${readTag(c.body).text.trim()}`]),
          ...eyes(r.reactions),
        ],
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const title =
      subject.kind === "pr"
        ? `PR #${String(number)} from ${subject.headRef ?? ""}`
        : `Ticket #${String(number)}`;
    return [
      title,
      `Labels: ${subject.labels.length ? subject.labels.join(", ") : "none"}`,
      ...(eyes(subject.reactions).length ? ["👀"] : []),
      "",
      ...items.flatMap((item) => [...item.lines, ""]),
    ].join("\n");
  }

  private issuesOrPr(number: number): string {
    return this.world.gh.subject(number).kind === "pr" ? "pull_request" : "issues";
  }

  private ref(number: number): Record<string, unknown> {
    return this.world.gh.subject(number).kind === "pr" ? { pull_request: { number } } : { issue: { number } };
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
