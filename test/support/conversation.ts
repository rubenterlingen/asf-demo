// A conversation on one ticket or PR, end to end: people comment, label and push, and GitHub sends
// each event to the factory's workflow, as a team repo's does; each run's job runs with a fake
// agent, as do the runs the factory starts itself. The conversation keeps what a person sees on the
// GitHub page after each thing that happens: matchSnapshot() compares that with
// test/snapshots/<name>.txt, and `npm run test:snapshots` rewrites them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readTag } from "../../lib/reply.ts";
import type { Scenario } from "./fake-claude.ts";
import { BOT_LOGIN, INSTALLATION_ID, type Comment } from "./fake-github.ts";
import { REPO, type World } from "./world.ts";

const SNAPSHOTS = resolve(import.meta.dirname, "../snapshots");

/** What the fake agent does in each run of a task, in order; a run past the list does nothing. */
export type Agents = Partial<Record<string, Scenario[]>>;

export class Conversation {
  private readonly world: World;
  private readonly number: number;
  private readonly frames: string[] = [];
  /** The events GitHub sent the factory's workflow, which haven't run yet. */
  private readonly events: { name: string; payload: object; number: number }[] = [];

  /** A conversation on subject `number`, which the test has added to the fake. */
  constructor(world: World, number: number) {
    this.world = world;
    this.number = number;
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

  /** `login` replies in the review thread of comment `to`, and GitHub sends the webhook. */
  async replyInThread(login: string, to: Comment, body: string): Promise<void> {
    const reply = this.world.gh.reviewComment(this.number, login, body, { replyTo: to.id });
    await this.deliver("pull_request_review_comment", login, {
      action: "created",
      pull_request: { number: this.number },
      comment: { id: reply.id },
    });
    this.frame(`${login} replies in the thread`);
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

  /** `login` merges the PR, and GitHub sends the webhook. */
  async close(login: string): Promise<void> {
    this.world.gh.subject(this.number).state = "MERGED";
    await this.deliver("pull_request", login, { action: "closed", ...this.ref });
    this.frame(`${login} merges the PR`);
  }

  /**
   * Runs what GitHub sent the factory's workflow, and the runs the factory started itself, until
   * nothing is left, one at a time, as a subject's concurrency group lets them. The page is kept
   * while each run works, and once all is done.
   */
  async settle(agents: Agents = {}): Promise<void> {
    const { gh } = this.world;
    // Each task of a run does what is next on its list; the run takes it off once the task ran.
    const claude = () => ({
      tasks: Object.fromEntries(Object.entries(agents).map(([task, list]) => [task, list?.[0] ?? {}])),
    });
    for (;;) {
      // A subject's concurrency group keeps one run waiting: a run the factory started itself
      // takes the place of a run an event left waiting.
      if (gh.workflowRuns.some((r) => r.status === "queued")) this.events.length = 0;
      const event = this.events.shift();
      if (event) {
        await this.run(this.world.job({ number: event.number, webhook: event, claude: claude() }), agents);
        continue;
      }
      const run = gh.workflowRuns.find((r) => r.status === "queued");
      if (!run) break;
      run.status = "in_progress";
      const job = this.world.job({
        number: Number(run.inputs.number),
        task: null,
        runId: String(run.id),
        try: Number(run.inputs.try ?? 1),
        ...(run.inputs.queue ? { queue: run.inputs.queue } : {}),
        claude: claude(),
      });
      await this.run(job, agents);
      run.status = "completed";
    }
    this.frame("when the runs are over");
  }

  /**
   * Runs a job, and keeps the page while it works, when its routing step started a run; then takes
   * each task that ran off its list in `agents`.
   */
  private async run(job: ReturnType<World["job"]>, agents: Agents): Promise<void> {
    await job.begin();
    const begun = job.state as { current?: { task: string }; checklist: { done: number } } | undefined;
    if (begun?.current) {
      const { tryNumber } = job;
      this.frame(`while ${begun.current.task} works${tryNumber > 1 ? ` (try ${String(tryNumber)})` : ""}`);
    }
    await job.run();
    const state = job.state as { checklist: { steps: { task: string; key: string }[] } } | undefined;
    for (const step of state?.checklist.steps.slice(begun?.checklist.done ?? 0) ?? []) {
      // Plan's scenario on a PR is `plan-pr`, as its prompt there is its own.
      const onPr = this.world.gh.subjects.get(Number(step.key))?.kind === "pr";
      agents[step.task === "plan" && onPr ? "plan-pr" : step.task]?.shift();
    }
    await job.end();
  }

  /** Keeps the page as it is now, under `caption`. */
  frame(caption: string): void {
    this.frames.push(`## ${caption}\n\n${this.render()}`);
  }

  /** Every page kept so far, in order. */
  get timeline(): string {
    return this.frames.join("\n");
  }

  /**
   * The subject as its GitHub page shows it: labels, then each comment and review in order,
   * with the replies in each review thread under its first comment.
   */
  private render(): string {
    const subject = this.world.gh.subject(this.number);
    const reviewComments = subject.reviews.flatMap((r) => r.comments);
    const replies = (to: Comment) =>
      reviewComments
        .filter((c) => c.replyTo === to.id)
        .map((c) => `    ↳ ${c.author}: ${readTag(c.body).text.trim()}`);
    const text = (body: string) =>
      readTag(body)
        .text.trim()
        .split("\n")
        .map((line) => `  ${line}`.trimEnd());
    const items = [
      ...subject.comments.map((c) => ({
        at: c.createdAt,
        lines: [`${c.author}:`, ...text(c.body)],
      })),
      // A review that is only replies shows in its threads.
      ...subject.reviews
        .filter((r) => r.body.trim() || r.comments.some((c) => c.replyTo === undefined))
        .map((r) => ({
          at: r.createdAt,
          lines: [
            `${r.author} reviewed${r.event ? ` (${r.event})` : ""}:`,
            ...text(r.body),
            ...r.comments
              .filter((c) => c.replyTo === undefined)
              .flatMap((c) => [
                `  > ${c.path ?? ""}:${String(c.line ?? "")}: ${readTag(c.body).text.trim()}`,
                ...replies(c),
              ]),
          ],
        })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const state = { OPEN: "", CLOSED: " (closed)", MERGED: " (merged)" }[subject.state];
    const title = this.isPr
      ? `PR #${String(this.number)} from ${subject.headRef ?? ""}${state}`
      : `Ticket #${String(this.number)}`;
    return [
      title,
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

  /**
   * GitHub sends the event to the factory's workflow, which runs on it unless a bot sent it, as a
   * team repo's caller says.
   */
  private deliver(event: string, login: string, payload: object): Promise<void> {
    if (login !== BOT_LOGIN) {
      this.events.push({
        name: event,
        number: this.number,
        payload: {
          repository: { full_name: REPO },
          installation: { id: INSTALLATION_ID },
          sender: { login, type: "User" },
          ...payload,
        },
      });
    }
    return Promise.resolve();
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
