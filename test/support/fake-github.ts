// A local HTTP server that answers the REST and GraphQL calls the factory makes, from in-memory state.
// Tests set up tickets and PRs on it, run a job against it, and read the result off it.
import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { readTag, type Tag } from "../../lib/reply.ts";
import { zip } from "./zip.ts";

export const CLIENT_ID = "Iv23liFakeClientId";
export const INSTALLATION_ID = 77;
/** An issue's REST `id`, which GitHub keeps apart from its number: here the number plus this. */
const ISSUE_ID_BASE = 500_000;
export const ACTIONS_TOKEN = "actions-token";
/** The repo the factory runs in, where its workflows run. */
export const FACTORY_REPO = "rubenterlingen/asf-demo";
const WORKFLOWS = resolve(import.meta.dirname, "../../.github/workflows");

/** The App's key pair: tests hand the private key to the factory, the fake checks JWTs with the public one. */
export const APP_KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
export const APP_SLUG = "asf-demo";
export const BOT_LOGIN = `${APP_SLUG}[bot]`;
export const BOT_ID = 4242;
/** The test account's personal token, and its login: a person with Triage, not the App. */
export const TESTER_TOKEN = "tester-token";
export const TESTER_LOGIN = "asf-tester";

export type Comment = {
  id: number;
  nodeId: string;
  url: string;
  body: string;
  author: string;
  /** The last one to edit it, when that isn't the author. */
  editor?: string;
  createdAt: string;
  updatedAt: string;
  /** A review comment's file and line. */
  path?: string;
  line?: number;
  /** A multi-line review comment's first line and the side its lines are on. */
  startLine?: number;
  side?: string;
  /** A reply in a review thread: the ID of the thread's first comment. */
  replyTo?: number;
};

/**
 * `event` is how the App posted it: COMMENT, APPROVE or REQUEST_CHANGES. `state` is how GitHub
 * shows it (COMMENTED by default), and `commit` the head commit it reviewed.
 */
export type Review = Comment & { comments: Comment[]; event?: string; state?: string; commit?: string };

/** A commit on a PR, with the CI results GitHub rolls up for it. */
export type Commit = {
  oid: string;
  message: string;
  committedAt: string;
  /** A merge commit, with two parents, as an "Update branch". */
  merge?: boolean;
  /** The rolled-up state, as SUCCESS, FAILURE or PENDING; none without CI. */
  ci?: string;
  checks: { name: string; conclusion: string; url: string }[];
};

/** A label added to or taken off a subject, as its timeline shows it. */
export type LabelChange = {
  action: "labeled" | "unlabeled";
  label: string;
  actor: string;
  createdAt: string;
};

export type Subject = {
  number: number;
  url: string;
  kind: "ticket" | "pr";
  nodeId: string;
  title: string;
  body: string;
  author: string;
  createdAt: string;
  headRef?: string;
  /** The branch a PR opened through the API merges into. */
  base?: string;
  /** A PR's head commit. */
  headOid?: string;
  /** A PR whose head branch is in a fork. */
  fromFork?: boolean;
  lastEditedAt: string | null;
  editor: string | null;
  labels: string[];
  state: "OPEN" | "CLOSED" | "MERGED";
  /** When it closed, and why, for a ticket: completed or not_planned. */
  closedAt?: string;
  stateReason?: string;
  comments: Comment[];
  reviews: Review[];
  /** A PR's commits, oldest first. */
  commits: Commit[];
  /** The tickets a PR closes, as GitHub's closing references. */
  closes: number[];
  /** The issue this one is a sub-issue of, by its number. */
  parent?: number;
  labelHistory: LabelChange[];
};

/** The fake's answer to one call: JSON, or `raw` bytes such as an artifact's zip. */
type Answer = { status: number; body?: unknown; raw?: Buffer; contentType?: string };

/** GitHub's answer to a token without the permission a call needs, in REST and in GraphQL. */
const FORBIDDEN = "Resource not accessible by integration";
const forbidden: Answer = { status: 403, body: { message: FORBIDDEN } };

/**
 * The permission a REST read of the target repo needs, by its path under the repo, as GitHub's
 * "Permissions required for GitHub Apps" lists it: those the tools make.
 */
const READ_PERMISSIONS: [RegExp, string][] = [
  [/^\/pulls(\/|$)/, "pull_requests"],
  [/^\/issues(\/|$)/, "issues"],
];

/** A pending mark as its blob holds it (lib/pending.ts), and its ref. */
export type PendingMarkBlob = {
  ref: string;
  queue: string;
  repo: string;
  key: string;
  try: number;
  trigger?: string;
  /** A hand-off's: the ID of the App's comment that holds its task and instruction. */
  handOff?: number;
  createdAt: string;
};

/** A run of one of the factory's workflows, started with workflow_dispatch. */
export type WorkflowRun = {
  id: number;
  /** 1, or more once the run was re-run. */
  attempt: number;
  workflow: string;
  ref: string;
  inputs: Record<string, string>;
  /** The workflow's run-name, with its inputs filled in. */
  title: string;
  group: string;
  cancelInProgress: boolean;
  status: "queued" | "pending" | "in_progress" | "completed";
  /** When the run was created, by the fake's clock. */
  createdAt: string;
  conclusion: "cancelled" | null;
  /** When its job started, by the fake's clock; none while it waits. */
  startedAt?: string;
  /** Its job's log, as Actions serves it once the job is done. */
  log?: string;
  /**
   * How many more reads of the run, listed or by its ID, show its workflow's name as its title,
   * as GitHub does right after it started the run, before the run-name is filled in.
   */
  untitledReads?: number;
};

export class FakeGitHub {
  readonly subjects = new Map<number, Subject>();
  private factoryFake: FakeGitHub | undefined;
  /** asf-demo's tickets, beside the target repo's: where a retro's factory tickets go. */
  get factory(): FakeGitHub {
    this.factoryFake ??= new FakeGitHub(FACTORY_REPO);
    return this.factoryFake;
  }
  /** Roles per login, as GitHub's collaborator permission endpoint reports them. */
  readonly roles = new Map<string, string>();
  /** Author associations per login, as GraphQL's authorAssociation reports them: NONE by default. */
  readonly associations = new Map<string, string>();
  /** The writes made, in order, as `<what> <target>`: comments, their edits and deletions, runs started. */
  readonly writes: string[] = [];
  /** The calls made as the App itself, with a JWT, as `<method> <path>`. */
  readonly appCalls: string[] = [];
  /** The repos each installation token was made for, by name. */
  private readonly tokenRepos = new Map<string, string[]>();
  /** The permissions each installation token was limited to, when it was. */
  readonly tokenPermissions = new Map<string, Record<string, string>>();
  /** Where the factory's Actions artifacts are, one folder per artifact, as the runs upload them. */
  artifactDir = "";
  /** Artifacts past their retention: listed as expired, and not downloadable. */
  readonly expiredArtifacts = new Set<string>();
  /** Artifacts listed as there, but gone by their download, as when one expires in between. */
  readonly goneArtifacts = new Set<string>();
  readonly workflowRuns: WorkflowRun[] = [];
  /** The repo's refs outside its branches, as `refs/...` to the SHA they point at: the pending marks. */
  readonly refs = new Map<string, string>();
  /** The repo's blobs, by SHA. */
  readonly blobs = new Map<string, string>();
  /** The labels added or removed through the API, in order: each a webhook on GitHub. */
  readonly labelEvents: { number: number; action: "labeled" | "unlabeled"; label: string; actor: string }[] =
    [];
  /** The pushes to branches, as the repository activity API lists them. */
  readonly activity: { ref: string; activity_type: "push"; timestamp: string; actor: { login: string } }[] =
    [];
  /** The reactions on comments and review comments (`review`), by whom, in order. */
  readonly reactions: { id: number; review: boolean; content: string; by: string }[] = [];
  /** The reactions on tickets and PRs themselves, by their number. */
  readonly subjectReactions: { number: number; content: string; by: string }[] = [];
  /** The GETs answered 304 Not Modified, as a conditional request's ETag still matched, by path. */
  readonly notModified: string[] = [];
  /** The repo's labels, as its label API knows them. */
  readonly repoLabels = new Set<string>();
  /** The branches deleted through the API, in order. */
  readonly deletedBranches: string[] = [];
  /** Installation tokens the fake handed out; `false` once expired or revoked. */
  readonly tokens = new Map<string, boolean>();
  url = "";
  /** Makes every call to the Actions API fail, as when GitHub's API errors. */
  failActions = false;
  /** Answers a review with inline comments with 422, as GitHub does for a line outside the diff. */
  rejectsInlineComments = false;
  /** Makes every new comment fail, as when GitHub's API errors. */
  failNewComments = false;
  /** Answers every workflow_dispatch with a bare 204, as without the run's ID. */
  startsWithoutRunId = false;
  /** Makes the calls it returns true for fail, as when GitHub's API errors, given the method and path. */
  failCalls: ((method: string, path: string) => boolean) | undefined;
  /** Makes every listing of a workflow's runs fail. */
  failRunListings = false;
  /** Listing the repo's runs, as by their status, fails. */
  failRunsListing = false;
  /** How many listings of a workflow's runs leave out its newest run, as one GitHub hasn't listed yet. */
  unlistedRuns = 0;
  /**
   * Leaves the queued runs out of the runs listed by status, as GitHub does for a while with a run
   * it has just created. A run by ID still answers.
   */
  unlistsQueuedRuns = false;
  /** Makes every read of one run by its ID fail, as when GitHub's API errors. */
  failRunReads = false;
  /** Makes every write of a pending mark's blob fail, as when GitHub's API errors. */
  failMarkWrites = false;
  /** Makes the workflow_dispatches it returns true for fail, as when GitHub's API errors. */
  failStart: ((file: string, inputs: Record<string, string>) => boolean) | undefined;
  /** Runs once, after the next subject read was answered from the state before it. */
  private afterRead: (() => Promise<void> | void) | undefined;
  private firedRead: (() => Promise<void> | void) | undefined;

  /** How long each call takes to answer, in real ms, as a slow GitHub. */
  latencyMs = 0;
  /** How far the fake's clock moves on each timestamp it hands out, in ms. */
  tickMs = 60_000;
  /** Runs before each call is answered, so a test can act as the rest of the factory. */
  onRequest: (() => void) | undefined;

  private nextId = 1000;
  private clock = Date.parse("2026-11-20T10:00:00Z");
  private server = createServer((req, res) => {
    this.handle(req, res).catch((error: unknown) => {
      send(res, 500, { message: String(error) }, new Date(this.now()).toUTCString());
    });
  });

  readonly repo: string;

  constructor(repo: string) {
    this.repo = repo;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** A timestamp later than every earlier one. */
  /** The pending marks in the repo (lib/pending.ts), oldest first, as their blobs hold them, with their ref. */
  pendingMarks(): PendingMarkBlob[] {
    return [...this.refs]
      .filter(([ref]) => ref.startsWith("refs/factory/pending/"))
      .map(([ref, sha]) => ({
        ref,
        ...(JSON.parse(this.blobs.get(sha) ?? "{}") as Omit<PendingMarkBlob, "ref">),
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ref.localeCompare(b.ref));
  }

  /**
   * Writes a pending mark (lib/pending.ts) as anyone who may push can: a ref and its blob, with
   * whatever the blob claims.
   */
  forgeMark(queueKey: string, mark: Record<string, unknown>): void {
    const content = JSON.stringify({ createdAt: new Date(this.now()).toISOString(), try: 1, ...mark });
    const sha = createHash("sha1").update(content).digest("hex");
    this.blobs.set(sha, content);
    this.refs.set(`refs/factory/pending/${queueKey}/1-forged-${String(this.refs.size)}`, sha);
  }

  /** Makes every pending mark `ms` older, as when time passed since they were written. */
  ageMarks(ms: number): void {
    for (const [ref, sha] of this.refs) {
      if (!ref.startsWith("refs/factory/pending/")) continue;
      const mark = JSON.parse(this.blobs.get(sha) ?? "{}") as { createdAt: string };
      mark.createdAt = new Date(Date.parse(mark.createdAt) - ms).toISOString();
      const content = JSON.stringify(mark);
      const aged = createHash("sha1").update(content).digest("hex");
      this.blobs.set(aged, content);
      this.refs.set(ref, aged);
    }
  }

  now(): string {
    this.clock += this.tickMs;
    return new Date(this.clock).toISOString();
  }

  /** The fake's clock, in ms, without moving it. */
  get time(): number {
    return this.clock;
  }

  addSubject(number: number, kind: "ticket" | "pr", headRef?: string): Subject {
    const path = kind === "pr" ? "pull" : "issues";
    const subject: Subject = {
      number,
      url: `https://github.com/${this.repo}/${path}/${String(number)}`,
      kind,
      nodeId: `S_${String(number)}`,
      title: `${kind === "pr" ? "PR" : "Ticket"} ${String(number)}`,
      body: "",
      // The factory opens its PRs from agent/ branches: a person's PR from one sets its author.
      author: kind === "pr" && headRef?.startsWith("agent/") ? BOT_LOGIN : "ruben",
      createdAt: this.now(),
      headRef,
      ...(kind === "pr" ? { headOid: `head${String(number)}` } : {}),
      lastEditedAt: null,
      editor: null,
      labels: [],
      state: "OPEN",
      comments: [],
      reviews: [],
      // A PR has its head commit.
      commits:
        kind === "pr"
          ? [{ oid: `head${String(number)}`, message: "Start", committedAt: this.now(), checks: [] }]
          : [],
      closes: [],
      labelHistory: [],
    };
    this.subjects.set(number, subject);
    return subject;
  }

  subject(number: number): Subject {
    const subject = this.subjects.get(number);
    if (!subject) throw new Error(`No subject #${String(number)}`);
    return subject;
  }

  comment(number: number, author: string, body: string): Comment {
    const comment = this.newComment(
      author,
      body,
      (id) => `${this.subject(number).url}#issuecomment-${String(id)}`,
    );
    this.subject(number).comments.push(comment);
    return comment;
  }

  review(number: number, author: string, body: string): Review {
    const review: Review = {
      ...this.newComment(author, body, (id) => `${this.subject(number).url}#pullrequestreview-${String(id)}`),
      comments: [],
    };
    this.subject(number).reviews.push(review);
    return review;
  }

  /**
   * `author` comments on a PR's line, or with `replyTo` replies in the thread of that review
   * comment, as GitHub posts a single comment: in a review of its own, with no body.
   */
  reviewComment(
    number: number,
    author: string,
    body: string,
    { path = "src/fetch.ts", line = 10, replyTo }: { path?: string; line?: number; replyTo?: number } = {},
  ): Comment {
    const to = replyTo === undefined ? undefined : this.findReviewComment(replyTo);
    if (replyTo !== undefined && !to) throw new Error(`No review comment ${String(replyTo)}`);
    const review = this.review(number, author, "");
    const comment: Comment = {
      ...this.newComment(author, body, (id) => `${this.subject(number).url}#discussion_r${String(id)}`),
      path: to?.path ?? path,
      line: to?.line ?? line,
      ...(to ? { replyTo: to.replyTo ?? to.id } : {}),
    };
    review.comments.push(comment);
    return comment;
  }

  editBody(number: number, editor: string): void {
    const subject = this.subject(number);
    subject.lastEditedAt = this.now();
    subject.editor = editor;
  }

  /** `actor` adds `label` to a subject, as its timeline shows it. */
  addLabel(number: number, label: string, actor = "ruben"): void {
    const subject = this.subject(number);
    if (!subject.labels.includes(label)) subject.labels.push(label);
    subject.labelHistory.push({ action: "labeled", label, actor, createdAt: this.now() });
  }

  /** Adds a commit to a PR, which becomes its head; `ci` is the commit's rolled-up CI state. */
  addCommit(number: number, oid: string, ci?: string, checks: Commit["checks"] = []): Commit {
    const subject = this.subject(number);
    const commit = { oid, message: `Commit ${oid}`, committedAt: this.now(), ci, checks };
    subject.commits.push(commit);
    subject.headOid = oid;
    return commit;
  }

  /**
   * Adds a run of `<task>.yml` on subject `number`, as Actions shows it once the router started it.
   * A job's begin adds its own, unless the router's is there.
   */
  addRun(
    id: number,
    task: string,
    number: number | string,
    {
      status = "in_progress",
      attempt = 1,
      try: tryNumber = 1,
    }: { status?: WorkflowRun["status"]; attempt?: number; try?: number } = {},
  ): WorkflowRun {
    const run: WorkflowRun = {
      id,
      attempt,
      workflow: `${task}.yml`,
      ref: "refs/heads/main",
      inputs: { repo: this.repo, number: String(number), try: String(tryNumber) },
      title: `${task} · ${this.repo}#${String(number)} · try ${String(tryNumber)}`,
      group: "",
      cancelInProgress: false,
      status,
      createdAt: this.now(),
      conclusion: null,
    };
    this.workflowRuns.push(run);
    return run;
  }

  /** Records a push to `branch` by `login`, as GitHub's activity API shows it. */
  push(branch: string, login: string): void {
    this.activity.push({
      ref: `refs/heads/${branch}`,
      activity_type: "push",
      timestamp: this.now(),
      actor: { login },
    });
  }

  /** A number no subject has yet, as GitHub gives a new ticket or PR. */
  nextNumber(): number {
    return Math.max(99, ...this.subjects.keys()) + 1;
  }

  /** Adds an inline comment to `review` on PR `number`, which starts a review thread. */
  inlineComment(number: number, review: Review, body: string, path = "README.md", line = 1): Comment {
    const comment = {
      ...this.newComment(
        review.author,
        body,
        (id) => `${this.subject(number).url}#discussion_r${String(id)}`,
      ),
      path,
      line,
    };
    review.comments.push(comment);
    return comment;
  }

  /** Closes a subject: a ticket as `reason`, a PR without merging. */
  close(number: number, reason?: string): void {
    const subject = this.subject(number);
    if (subject.state !== "OPEN") return;
    subject.state = "CLOSED";
    subject.closedAt = this.now();
    if (reason) subject.stateReason = reason;
  }

  /** Edits a comment as `editor`. */
  editComment(comment: Comment, editor: string, body: string): void {
    comment.body = body;
    comment.editor = editor;
    comment.updatedAt = this.now();
  }

  /** Runs `hook` once, right after the next subject read: what it changes, that read doesn't see. */
  afterNextRead(hook: () => Promise<void> | void): void {
    this.afterRead = hook;
  }

  /** Expires every installation token handed out so far, as an hour passing would. */
  expireTokens(): void {
    for (const token of this.tokens.keys()) this.tokens.set(token, false);
  }

  /** The App's comments on a subject, without their tags: its replies, as people see them. */
  replies(number: number): string[] {
    return this.subject(number)
      .comments.filter((c) => c.author === BOT_LOGIN && readTag(c.body).kind !== "working")
      .map((c) => readTag(c.body).text);
  }

  /** The App's working comments on a subject, as `<run> <line>`, without their checklist. */
  working(number: number): string[] {
    return this.subject(number).comments.flatMap((c) => {
      const ending = readTag(c.body);
      return c.author === BOT_LOGIN && ending.kind === "working"
        ? [`${ending.run} ${ending.text.split("\n\n")[0] ?? ""}`]
        : [];
    });
  }

  /** The checklists of the App's working comments on a subject, as they read. */
  checklists(number: number): string[] {
    return this.subject(number).comments.flatMap((c) => {
      const ending = readTag(c.body);
      return c.author === BOT_LOGIN && ending.kind === "working"
        ? [ending.text.split("\n\n").slice(1).join("\n\n").trim()]
        : [];
    });
  }

  /** The App's working comments in a PR's review threads, as `<thread> <run> <text>`. */
  threadWorking(number: number): string[] {
    return this.subject(number).reviews.flatMap((r) =>
      r.comments.flatMap((c) => {
        const ending = readTag(c.body);
        return c.author === BOT_LOGIN && ending.kind === "working"
          ? [`${String(c.replyTo ?? c.id)} ${ending.run} ${ending.text}`]
          : [];
      }),
    );
  }

  /** The App's replies in a PR's review threads, without their tags, as `<thread> <text>`. */
  threadReplies(number: number): string[] {
    return this.subject(number).reviews.flatMap((r) =>
      r.comments.flatMap((c) =>
        c.author === BOT_LOGIN && c.replyTo !== undefined && readTag(c.body).kind !== "working"
          ? [`${String(c.replyTo)} ${readTag(c.body).text}`]
          : [],
      ),
    );
  }

  /** The App's reviews on a PR, as `<event> <body without its tag>`, each with its inline comments. */
  appReviews(number: number): { review: string; comments: string[] }[] {
    return this.subject(number)
      .reviews.filter((r) => r.author === BOT_LOGIN)
      .map((r) => ({
        review: `${r.event ?? ""} ${readTag(r.body).text}`,
        comments: r.comments.map(
          (c) =>
            `${c.path ?? ""}:${c.startLine === undefined ? "" : `${String(c.startLine)}-`}${String(c.line ?? "")} ${c.body}`,
        ),
      }));
  }

  /** The reply tags on a subject's comments, as the factory reads them. */
  tags(number: number): Tag[] {
    return this.subject(number).comments.flatMap((c) => {
      const ending = readTag(c.body);
      return ending.kind === "reply" ? [ending.tag] : [];
    });
  }

  private newComment(author: string, body: string, url: (id: number) => string): Comment {
    const id = this.nextId++;
    const now = this.now();
    return {
      id,
      nodeId: `C_${String(id)}`,
      url: url(id),
      body,
      author,
      createdAt: now,
      updatedAt: now,
    };
  }

  private findComment(id: number): Comment | undefined {
    for (const subject of this.subjects.values()) {
      const found = subject.comments.find((c) => c.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private findReviewComment(id: number): Comment | undefined {
    for (const subject of this.subjects.values()) {
      const found = subject.reviews.flatMap((r) => r.comments).find((c) => c.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const credential = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const { pathname: path, searchParams: query } = new URL(req.url ?? "/", this.url);
    const body = await readBody(req);
    const method = req.method ?? "GET";
    if (this.latencyMs) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    this.onRequest?.();
    let reply: Answer;
    if (this.failCalls?.(method, path)) {
      reply = { status: 500, body: { message: "Boom" } };
    } else if (credential.split(".").length === 3) {
      reply = verifyJwt(credential)
        ? this.routeApp(method, path, body)
        : { status: 401, body: { message: "Bad JWT" } };
    } else if (credential === ACTIONS_TOKEN || credential === TESTER_TOKEN || this.tokens.get(credential)) {
      reply = this.route(method, path, credential, body, query, String(req.headers["x-github-api-version"]));
    } else {
      reply = { status: 401, body: { message: "Bad credentials" } };
    }
    // GitHub's clock when it answered, as its Date header has it: before the hook changes anything.
    const date = new Date(this.now()).toUTCString();
    const hook = this.firedRead;
    this.firedRead = undefined;
    if (hook) await hook();
    if (reply.raw) {
      res.writeHead(reply.status, { "content-type": reply.contentType ?? "application/zip", date });
      res.end(reply.raw);
    } else if (method === "GET" && reply.status === 200) {
      // As GitHub's REST API: an ETag on each answer, and 304 to a request that names it still.
      const etag = `"${createHash("sha1").update(JSON.stringify(reply.body)).digest("hex")}"`;
      if (req.headers["if-none-match"] === etag) {
        this.notModified.push(path);
        res.writeHead(304, { etag, date });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json", etag, date });
        res.end(JSON.stringify(reply.body));
      }
    } else {
      send(res, reply.status, reply.body, date);
    }
  }

  /** Calls made as the App itself, with a JWT. */
  private routeApp(method: string, path: string, body: unknown): Answer {
    this.appCalls.push(`${method} ${path}`);
    if (method === "GET" && path === "/app") return { status: 200, body: { slug: APP_SLUG } };
    if (
      method === "GET" &&
      (path === `/repos/${this.repo}/installation` || path === `/repos/${FACTORY_REPO}/installation`)
    ) {
      return { status: 200, body: { id: INSTALLATION_ID } };
    }
    if (method === "POST" && path === `/app/installations/${String(INSTALLATION_ID)}/access_tokens`) {
      const token = `ghs_${String(this.tokens.size + 1)}`;
      this.tokens.set(token, true);
      const request = body as { repositories?: string[]; permissions?: Record<string, string> } | undefined;
      this.tokenRepos.set(token, request?.repositories ?? []);
      if (request?.permissions) this.tokenPermissions.set(token, request.permissions);
      return { status: 201, body: { token, expires_at: this.now() } };
    }
    return { status: 404, body: { message: `No fake for ${method} ${path} as the App` } };
  }

  /**
   * Whether `token` may read what `permission` covers: one limited to fewer permissions than the
   * App's needs it, at read or write; any other token may.
   */
  private mayRead(token: string, permission: string): boolean {
    const granted = this.tokenPermissions.get(token);
    return !granted || granted[permission] === "read" || granted[permission] === "write";
  }

  private route(
    method: string,
    rawPath: string,
    token: string,
    body: unknown,
    query: URLSearchParams,
    version: string,
  ): Answer {
    const viewer =
      token === ACTIONS_TOKEN ? "github-actions[bot]" : token === TESTER_TOKEN ? TESTER_LOGIN : BOT_LOGIN;
    const path = decodeURIComponent(rawPath);
    const repo = `/repos/${this.repo}`;
    let match: RegExpExecArray | null;

    if (method === "POST" && path === "/graphql") {
      return {
        status: 200,
        body: this.graphql(body, viewer, (permission) => this.mayRead(token, permission)),
      };
    }
    if (method === "GET" && path.startsWith(repo)) {
      const needs = READ_PERMISSIONS.find(([pattern]) => pattern.test(path.slice(repo.length)))?.[1];
      if (needs && !this.mayRead(token, needs)) return forbidden;
    }
    // asf-demo's own tickets, where a retro files the factory's: a fake of their own.
    if (
      this.repo !== FACTORY_REPO &&
      path.startsWith(`/repos/${FACTORY_REPO}/`) &&
      !path.startsWith(`/repos/${FACTORY_REPO}/actions/`)
    ) {
      return this.factory.route(method, rawPath, token, body, query, version);
    }
    if (method === "DELETE" && path === "/installation/token") {
      this.tokens.set(token, false);
      return { status: 204 };
    }

    if (method === "GET" && path === "/user") {
      return token === TESTER_TOKEN ? { status: 200, body: { login: TESTER_LOGIN } } : forbidden;
    }
    const people = this.people(method, path, viewer, body, query);
    if (people) return people;
    if (method === "GET" && (match = /^\/users\/(.+)$/.exec(path))) {
      return match[1] === BOT_LOGIN ? { status: 200, body: { id: BOT_ID } } : { status: 404, body: {} };
    }
    if (method === "GET" && (match = /^\/repos\/[^/]+\/[^/]+\/collaborators\/(.+)\/permission$/.exec(path))) {
      const role = this.roles.get(match[1] ?? "");
      return role
        ? { status: 200, body: { role_name: role } }
        : { status: 404, body: { message: "Not Found" } };
    }
    if (path.startsWith(`/repos/${FACTORY_REPO}/actions/`)) {
      if (this.failActions) return { status: 500, body: { message: "Boom" } };
      // The job's GITHUB_TOKEN, or an App token made for asf-demo, as the receiver's.
      const factoryToken =
        token === ACTIONS_TOKEN || this.tokenRepos.get(token)?.includes(FACTORY_REPO.split("/")[1] ?? "");
      return factoryToken
        ? this.actions(method, path.slice(`/repos/${FACTORY_REPO}/actions`.length), body, query, version)
        : forbidden;
    }
    if (
      method === "POST" &&
      (match = new RegExp(`^${repo}/(issues|pulls)/comments/(\\d+)/reactions$`).exec(path))
    ) {
      const review = match[1] === "pulls";
      const id = Number(match[2]);
      const comment = review ? this.findReviewComment(id) : this.findComment(id);
      if (!comment) return { status: 404, body: { message: "Not Found" } };
      const content = (body as { content: string }).content;
      const by = viewer;
      const seen = this.reactions.some(
        (r) => r.id === id && r.review === review && r.content === content && r.by === by,
      );
      if (!seen) this.reactions.push({ id, review, content, by });
      return { status: seen ? 200 : 201, body: { content } };
    }
    if ((match = new RegExp(`^${repo}/issues/comments/(\\d+)$`).exec(path))) {
      const comment = this.findComment(Number(match[1]));
      if (!comment) return { status: 404, body: {} };
      if (method === "DELETE") {
        for (const subject of this.subjects.values())
          subject.comments = subject.comments.filter((c) => c !== comment);
        this.writes.push(`delete ${String(comment.id)}`);
        return { status: 204 };
      }
      if (method === "PATCH") {
        comment.body = (body as { body: string }).body;
        comment.updatedAt = this.now();
        this.writes.push(`edit ${String(comment.id)}`);
      }
      return { status: 200, body: { id: comment.id, body: comment.body } };
    }
    if ((match = new RegExp(`^${repo}/pulls/comments/(\\d+)$`).exec(path))) {
      const comment = this.findReviewComment(Number(match[1]));
      if (!comment) return { status: 404, body: {} };
      if (method === "DELETE") {
        for (const subject of this.subjects.values())
          for (const review of subject.reviews)
            review.comments = review.comments.filter((c) => c !== comment);
        this.writes.push(`delete ${String(comment.id)}`);
        return { status: 204 };
      }
      if (method === "PATCH") {
        comment.body = (body as { body: string }).body;
        comment.updatedAt = this.now();
        this.writes.push(`edit ${String(comment.id)}`);
      }
      return { status: 200, body: { id: comment.id, body: comment.body } };
    }
    if (
      method === "POST" &&
      (match = new RegExp(`^${repo}/pulls/(\\d+)/comments/(\\d+)/replies$`).exec(path))
    ) {
      if (this.failNewComments) return { status: 500, body: { message: "Boom" } };
      const to = this.findReviewComment(Number(match[2]));
      // GitHub replies only to a thread's first comment.
      if (!to || to.replyTo !== undefined) return { status: 404, body: { message: "Not Found" } };
      const reply = this.reviewComment(Number(match[1]), viewer, (body as { body: string }).body, {
        replyTo: to.id,
      });
      this.writes.push(`reply ${String(reply.id)}`);
      return {
        status: 201,
        body: {
          id: reply.id,
          body: reply.body,
          user: { login: viewer },
          created_at: reply.createdAt,
          in_reply_to_id: to.id,
        },
      };
    }
    if (method === "GET" && (match = new RegExp(`^${repo}/issues/(\\d+)/comments$`).exec(path))) {
      // Oldest first, those updated at or after `since`, one page.
      const since = Date.parse(query.get("since") ?? "") || 0;
      const comments = this.subjects.get(Number(match[1]))?.comments ?? [];
      return {
        status: 200,
        body: comments
          .filter((c) => Date.parse(c.updatedAt) >= since)
          .slice(0, Number(query.get("per_page") ?? 30))
          .map((c) => ({
            id: c.id,
            body: c.body,
            user: { login: c.author },
            created_at: c.createdAt,
            updated_at: c.updatedAt,
          })),
      };
    }
    if (method === "POST" && (match = new RegExp(`^${repo}/issues/(\\d+)/comments$`).exec(path))) {
      if (this.failNewComments) return { status: 500, body: { message: "Boom" } };
      const comment = this.comment(Number(match[1]), viewer, (body as { body: string }).body);
      this.writes.push(`comment ${String(comment.id)}`);
      return {
        status: 201,
        body: { id: comment.id, body: comment.body, user: { login: viewer }, created_at: comment.createdAt },
      };
    }
    if (method === "GET" && path === `${repo}/activity`) {
      // Newest first, as GitHub lists a branch's pushes.
      const ref = query.get("ref");
      return { status: 200, body: [...this.activity].reverse().filter((a) => a.ref === ref) };
    }
    if (method === "POST" && (match = new RegExp(`^${repo}/pulls/(\\d+)/reviews$`).exec(path))) {
      const number = Number(match[1]);
      type Finding = { path: string; line: number; start_line?: number; side?: string; body: string };
      const posted = body as { body: string; event: string; commit_id?: string; comments?: Finding[] };
      if (this.rejectsInlineComments && posted.comments?.length) {
        return { status: 422, body: { message: "Pull request review thread line must be part of the diff" } };
      }
      const review = this.review(number, viewer, posted.body);
      review.event = posted.event;
      review.state = posted.event === "COMMENT" ? "COMMENTED" : posted.event;
      review.commit = posted.commit_id ?? this.subject(number).headOid;
      review.comments = (posted.comments ?? []).map((c) => ({
        ...this.newComment(viewer, c.body, (id) => `${this.subject(number).url}#discussion_r${String(id)}`),
        path: c.path,
        line: c.line,
        ...(c.start_line === undefined ? {} : { startLine: c.start_line }),
        side: c.side ?? "",
      }));
      return { status: 200, body: { id: review.id } };
    }
    if ((match = new RegExp(`^${repo}/issues/(\\d+)/labels(?:/(.+))?$`).exec(path))) {
      const subject = this.subjects.get(Number(match[1]));
      if (!subject) return { status: 404, body: {} };
      const name = match[2];
      if (method === "POST") {
        for (const label of (body as { labels: string[] }).labels) {
          if (subject.labels.includes(label)) continue;
          subject.labels.push(label);
          this.labelEvents.push({ number: subject.number, action: "labeled", label, actor: viewer });
          subject.labelHistory.push({ action: "labeled", label, actor: viewer, createdAt: this.now() });
        }
      } else if (method === "DELETE" && name) {
        if (!subject.labels.includes(name)) return { status: 404, body: { message: "Label does not exist" } };
        subject.labels = subject.labels.filter((label) => label !== name);
        this.labelEvents.push({ number: subject.number, action: "unlabeled", label: name, actor: viewer });
        subject.labelHistory.push({ action: "unlabeled", label: name, actor: viewer, createdAt: this.now() });
      }
      return { status: 200, body: subject.labels.map((label) => ({ name: label })) };
    }
    return { status: 404, body: { message: `No fake for ${method} ${path}` } };
  }

  /**
   * What a person does on tickets and PRs, and reads of them, beside what the factory does: open
   * and close tickets and PRs, labels, branches, reviews and review threads, the issue events.
   * Undefined for a call it doesn't answer.
   */
  private people(
    method: string,
    path: string,
    viewer: string,
    body: unknown,
    query: URLSearchParams,
  ): Answer | undefined {
    const repo = `/repos/${this.repo}`;
    const at = (re: string) => new RegExp(`^${repo}${re}$`).exec(path);
    let match: RegExpExecArray | null;
    const issue = (s: Subject) => ({
      id: ISSUE_ID_BASE + s.number,
      number: s.number,
      html_url: s.url,
      state: s.state === "OPEN" ? "open" : "closed",
      state_reason: s.stateReason ?? null,
      title: s.title,
      body: s.body,
      user: { login: s.author },
      created_at: s.createdAt,
      labels: s.labels.map((name) => ({ name })),
      ...(s.kind === "pr" ? { pull_request: {} } : {}),
    });
    const pull = (s: Subject) => ({
      number: s.number,
      user: { login: s.author },
      html_url: s.url,
      state: s.state === "OPEN" ? "open" : "closed",
      merged_at: s.state === "MERGED" ? (s.closedAt ?? null) : null,
      head: { ref: s.headRef ?? "", sha: s.headOid ?? "" },
      base: { ref: s.base ?? "main" },
      body: s.body,
      created_at: s.createdAt,
      closed_at: s.closedAt ?? null,
    });
    const reviewComment = (c: Comment, review: Review) => ({
      id: c.id,
      body: c.body,
      user: { login: c.author },
      created_at: c.createdAt,
      pull_request_review_id: review.id,
      ...(c.replyTo ? { in_reply_to_id: c.replyTo } : {}),
    });

    if ((match = at("/labels/(.+)")) && method === "GET") {
      return this.repoLabels.has(match[1] ?? "")
        ? { status: 200, body: { name: match[1] } }
        : { status: 404, body: { message: "Not Found" } };
    }
    // A person with Triage applies labels, but makes none, and pushes nothing.
    const triage =
      viewer === TESTER_LOGIN ? { status: 403, body: { message: "Must have admin rights" } } : undefined;
    if (at("/labels") && method === "POST") {
      if (triage) return triage;
      this.repoLabels.add((body as { name: string }).name);
      return { status: 201, body };
    }
    if (at("/issues") && method === "POST") {
      const posted = body as { title: string; body: string; labels?: string[] };
      const subject = this.addSubject(this.nextNumber(), "ticket");
      subject.title = posted.title;
      subject.body = posted.body;
      subject.author = viewer;
      for (const label of posted.labels ?? []) {
        subject.labels.push(label);
        subject.labelHistory.push({ action: "labeled", label, actor: viewer, createdAt: subject.createdAt });
      }
      return { status: 201, body: issue(subject) };
    }
    if (at("/issues") && method === "GET") {
      // Newest first, updated at or after `since`, PRs too, as GitHub lists them: open ones by
      // default, and only those with every label of `labels`.
      const since = Date.parse(query.get("since") ?? "") || 0;
      const state = query.get("state") ?? "open";
      const labels = query.get("labels")?.split(",") ?? [];
      const subjects = [...this.subjects.values()]
        .filter((s) => Date.parse(s.closedAt ?? s.createdAt) >= since || Date.parse(s.createdAt) >= since)
        .filter((s) => state === "all" || (state === "open") === (s.state === "OPEN"))
        .filter((s) => labels.every((label) => s.labels.includes(label)))
        .reverse();
      return { status: 200, body: subjects.map(issue) };
    }
    if ((match = at("/issues/(\\d+)/sub_issues")) && method === "POST") {
      const parent = this.subjects.get(Number(match[1]));
      const child = this.subjects.get((body as { sub_issue_id: number }).sub_issue_id - ISSUE_ID_BASE);
      if (!parent || !child) return { status: 404, body: {} };
      child.parent = parent.number;
      this.writes.push(`sub-issue ${String(child.number)} of ${String(parent.number)}`);
      return { status: 201, body: issue(parent) };
    }
    if ((match = at("/issues/(\\d+)")) && method === "GET") {
      const subject = this.subjects.get(Number(match[1]));
      return subject ? { status: 200, body: issue(subject) } : { status: 404, body: {} };
    }
    if ((match = at("/issues/(\\d+)/reactions")) && method === "POST") {
      const number = Number(match[1]);
      if (!this.subjects.has(number)) return { status: 404, body: {} };
      const { content } = body as { content: string };
      this.subjectReactions.push({ number, content, by: viewer });
      return { status: 201, body: { content } };
    }
    if ((match = at("/issues/(\\d+)")) && method === "PATCH") {
      const subject = this.subjects.get(Number(match[1]));
      if (!subject) return { status: 404, body: {} };
      const patch = body as { state?: string; state_reason?: string; body?: string };
      if (patch.body !== undefined) {
        subject.body = patch.body;
        subject.lastEditedAt = this.now();
        subject.editor = viewer;
        this.writes.push(`edit body ${String(subject.number)}`);
      }
      if (patch.state === "closed") {
        this.close(subject.number, patch.state_reason);
        this.writes.push(`close ${String(subject.number)}`);
      }
      return { status: 200, body: issue(subject) };
    }
    if ((match = at("/issues/(\\d+)/events")) && method === "GET") {
      const subject = this.subjects.get(Number(match[1]));
      if (!subject) return { status: 404, body: {} };
      return {
        status: 200,
        body: subject.labelHistory.map((change) => ({
          event: change.action,
          label: { name: change.label },
          actor: { login: change.actor },
          created_at: change.createdAt,
        })),
      };
    }
    if (at("") && method === "GET") return { status: 200, body: { default_branch: "main" } };
    if (at("/pulls") && method === "POST") {
      const posted = body as { title: string; body: string; head: string; base: string };
      const subject = this.addSubject(this.nextNumber(), "pr", posted.head);
      Object.assign(subject, { title: posted.title, body: posted.body, base: posted.base, author: viewer });
      this.writes.push(`open PR ${String(subject.number)}`);
      return { status: 201, body: pull(subject) };
    }
    if (at("/pulls") && method === "GET") {
      const [, ref] = /^[^:]+:(.+)$/.exec(query.get("head") ?? "") ?? [];
      const state = query.get("state") ?? "open";
      const pulls = [...this.subjects.values()].filter(
        (s) =>
          s.kind === "pr" &&
          (ref === undefined || s.headRef === ref) &&
          (state === "all" || (state === "open") === (s.state === "OPEN")),
      );
      return { status: 200, body: pulls.map(pull) };
    }
    if ((match = at("/pulls/(\\d+)"))) {
      const subject = this.subjects.get(Number(match[1]));
      if (subject?.kind !== "pr") return { status: 404, body: {} };
      const patch = body as { state?: string; body?: string };
      if (method === "PATCH" && patch.state === "closed") {
        this.close(subject.number);
        this.writes.push(`close ${String(subject.number)}`);
      }
      if (method === "PATCH" && patch.body !== undefined) {
        subject.body = patch.body;
        this.writes.push(`edit PR ${String(subject.number)}`);
      }
      return { status: 200, body: pull(subject) };
    }
    if ((match = at("/pulls/(\\d+)/commits")) && method === "GET") {
      const subject = this.subjects.get(Number(match[1]));
      if (subject?.kind !== "pr") return { status: 404, body: {} };
      return {
        status: 200,
        body: subject.commits.map((c) => ({ sha: c.oid, commit: { message: c.message } })),
      };
    }
    if ((match = at("/pulls/(\\d+)/reviews")) && method === "GET") {
      const subject = this.subjects.get(Number(match[1]));
      return {
        status: 200,
        body: (subject?.reviews ?? []).map((r) => ({
          id: r.id,
          body: r.body,
          user: { login: r.author },
          submitted_at: r.createdAt,
        })),
      };
    }
    if ((match = at("/pulls/(\\d+)/comments")) && method === "GET") {
      const subject = this.subjects.get(Number(match[1]));
      const comments = (subject?.reviews ?? []).flatMap((r) => r.comments.map((c) => reviewComment(c, r)));
      return { status: 200, body: comments.sort((a, b) => a.id - b.id) };
    }
    if (at("/git/blobs") && method === "POST") {
      if (this.failMarkWrites) return { status: 502, body: { message: "Bad Gateway" } };
      const { content } = body as { content: string };
      const sha = createHash("sha1").update(content).digest("hex");
      this.blobs.set(sha, content);
      return { status: 201, body: { sha } };
    }
    if ((match = at("/git/blobs/(\\w+)")) && method === "GET") {
      const content = this.blobs.get(match[1] ?? "");
      return content === undefined
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 200, body: { content: Buffer.from(content).toString("base64"), encoding: "base64" } };
    }
    if (at("/git/refs") && method === "POST") {
      const { ref, sha } = body as { ref: string; sha: string };
      if (this.refs.has(ref)) return { status: 422, body: { message: "Reference already exists" } };
      this.refs.set(ref, sha);
      return { status: 201, body: { ref, object: { sha } } };
    }
    if ((match = at("/git/matching-refs/(.+)")) && method === "GET") {
      const prefix = `refs/${match[1] ?? ""}`;
      return {
        status: 200,
        body: [...this.refs]
          .filter(([ref]) => ref.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([ref, sha]) => ({ ref, object: { sha, type: "blob" } })),
      };
    }
    if ((match = at("/git/refs/(factory/.+)")) && method === "DELETE") {
      const ref = `refs/${match[1] ?? ""}`;
      if (!this.refs.delete(ref)) return { status: 422, body: { message: "Reference does not exist" } };
      this.writes.push(`unmark ${ref}`);
      return { status: 204 };
    }
    if ((match = at("/git/refs/heads/(.+)")) && method === "DELETE") {
      if (triage) return triage;
      this.deletedBranches.push(match[1] ?? "");
      return { status: 204 };
    }
    return undefined;
  }

  /** The Actions API of the factory's own repo, as GITHUB_TOKEN sees it. */
  private actions(
    method: string,
    path: string,
    body: unknown,
    query: URLSearchParams,
    version: string,
  ): Answer {
    let match: RegExpExecArray | null;
    if (method === "POST" && (match = /^\/workflows\/([\w-]+\.yml)\/dispatches$/.exec(path))) {
      const { ref, inputs } = body as { ref: string; inputs: Record<string, string> };
      if (this.failStart?.(match[1] ?? "", inputs)) return { status: 500, body: { message: "Boom" } };
      const started = this.startWorkflow(match[1] ?? "", ref, inputs);
      // Only API version 2026-03-10 says which run it started.
      return started.status === 200 && (version !== "2026-03-10" || this.startsWithoutRunId)
        ? { status: 204 }
        : started;
    }
    if (method === "GET" && (match = /^\/workflows\/([\w-]+\.yml)\/runs$/.exec(path))) {
      if (this.failRunListings) return { status: 500, body: { message: "Boom" } };
      // Newest first, created at or after `created=>=<time>`; the newest are hidden for a while.
      const since = Date.parse((query.get("created") ?? ">=").slice(2)) || 0;
      const hidden = this.unlistedRuns > 0;
      if (hidden) this.unlistedRuns--;
      const workflow_runs = [...this.workflowRuns]
        .reverse()
        .filter((run) => run.workflow === match?.[1] && Date.parse(run.createdAt) >= since)
        .slice(hidden ? 1 : 0)
        .map((run) => ({ id: run.id, display_title: this.titleOf(run) }));
      return { status: 200, body: { total_count: workflow_runs.length, workflow_runs } };
    }
    if (method === "GET" && path === "/runs") {
      if (this.failRunsListing) return { status: 500, body: { message: "Boom" } };
      // Newest first, filtered by `status`, `per_page` (30 by default, at most 100) to a page.
      const status = query.get("status");
      const perPage = Math.min(Number(query.get("per_page") ?? 30), 100);
      const page = Number(query.get("page") ?? 1);
      const runs = [...this.workflowRuns]
        .reverse()
        .filter((run) => !status || run.status === status)
        .filter((run) => !this.unlistsQueuedRuns || run.status !== "queued")
        .map((run) => ({
          id: run.id,
          run_attempt: run.attempt,
          path: `.github/workflows/${run.workflow}`,
          display_title: this.titleOf(run),
          status: run.status,
          conclusion: run.conclusion,
        }));
      const workflow_runs = runs.slice((page - 1) * perPage, page * perPage);
      return { status: 200, body: { total_count: runs.length, workflow_runs } };
    }
    if (method === "GET" && (match = /^\/runs\/(\d+)$/.exec(path))) {
      if (this.failRunReads) return { status: 500, body: { message: "Boom" } };
      const run = this.workflowRuns.find((r) => r.id === Number(match?.[1]));
      if (!run) return { status: 404, body: { message: "Not Found" } };
      return {
        status: 200,
        body: {
          id: run.id,
          run_attempt: run.attempt,
          path: `.github/workflows/${run.workflow}`,
          display_title: this.titleOf(run),
          status: run.status,
          conclusion: run.conclusion,
          run_started_at: run.startedAt ?? run.createdAt,
        },
      };
    }
    if (method === "GET" && (match = /^\/jobs\/(\d+)\/logs$/.exec(path))) {
      const run = this.workflowRuns.find((r) => r.id === Number(match?.[1]));
      if (run?.log === undefined) return { status: 404, body: { message: "Not Found" } };
      return { status: 200, raw: Buffer.from(run.log), contentType: "text/plain" };
    }
    if (method === "GET" && path === "/artifacts") return this.listArtifacts(query.get("name") ?? "");
    if (method === "GET" && (match = /^\/artifacts\/(\d+)\/zip$/.exec(path))) {
      const name = this.artifactNames()[Number(match[1]) - 1];
      if (!name || this.expiredArtifacts.has(name) || this.goneArtifacts.has(name)) {
        return { status: 410, body: { message: "Gone" } };
      }
      return { status: 200, raw: zip(join(this.artifactDir, name)) };
    }
    if (method === "POST" && (match = /^\/runs\/(\d+)\/cancel$/.exec(path))) {
      const run = this.workflowRuns.find((r) => r.id === Number(match?.[1]));
      if (!run) return { status: 404, body: {} };
      if (run.status === "completed")
        return { status: 409, body: { message: "Cannot cancel a completed run" } };
      this.finish(run);
      return { status: 202, body: {} };
    }
    return { status: 404, body: { message: `No fake for ${method} actions${path}` } };
  }

  /** A run's title as one read shows it: its workflow's name while it has `untitledReads` left. */
  private titleOf(run: WorkflowRun): string {
    if (!run.untitledReads) return run.title;
    run.untitledReads--;
    const yaml = readFileSync(join(WORKFLOWS, run.workflow), "utf8");
    return /^name: (.+)$/m.exec(yaml)?.[1] ?? run.workflow;
  }

  /**
   * Starts a workflow the way GitHub does, from its real file: its run-name and its workflow-level
   * concurrency, where cancel-in-progress cancels the group's other runs, and otherwise a new run
   * waits as the group's one pending run.
   */
  private startWorkflow(file: string, ref: string, inputs: Record<string, string>) {
    const path = join(WORKFLOWS, file);
    if (!existsSync(path)) return { status: 404, body: { message: "Not Found" } };
    const yaml = readFileSync(path, "utf8");
    if (!/^ {2}workflow_dispatch:/m.test(yaml)) {
      return { status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } };
    }
    // GitHub refuses an input the workflow doesn't declare.
    const declared = new Set([...yaml.matchAll(/^ {6}([\w-]+):$/gm)].map((m) => m[1]));
    const unexpected = Object.keys(inputs).filter((name) => !declared.has(name));
    if (unexpected.length) {
      return { status: 422, body: { message: `Unexpected inputs provided: ${JSON.stringify(unexpected)}` } };
    }
    // An expression's first part that is set: an input, the repo, or a quoted literal.
    const value = (part: string): string => {
      const input = /^inputs\.([\w-]+)$/.exec(part)?.[1];
      if (input !== undefined) return inputs[input] ?? "";
      if (part === "github.repository") return FACTORY_REPO;
      return /^'(.*)'$/.exec(part)?.[1] ?? "";
    };
    const fill = (text: string) =>
      text.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expression: string) =>
        expression
          .split("||")
          .map((part) => value(part.trim()))
          .reduce((first, next) => first || next, ""),
      );
    const title = fill(/^run-name: (.+)$/m.exec(yaml)?.[1] ?? file);
    const group = fill(/^concurrency:\n {2}group: (.+)$/m.exec(yaml)?.[1] ?? "");
    const cancel = /^concurrency:\n.*\n {2}cancel-in-progress: true$/m.test(yaml);

    const run: WorkflowRun = {
      id: 7000 + this.workflowRuns.length + 1,
      attempt: 1,
      workflow: file,
      ref,
      inputs,
      title,
      group,
      cancelInProgress: cancel,
      status: "queued",
      createdAt: this.now(),
      conclusion: null,
    };
    const others = group
      ? this.workflowRuns.filter((r) => r.group === group && r.status !== "completed")
      : [];
    for (const other of others) {
      if (cancel || other.status === "pending") this.finish(other);
      else run.status = "pending";
    }
    this.workflowRuns.push(run);
    this.writes.push(`start ${file}`);
    const url = `https://api.github.com/repos/${FACTORY_REPO}/actions/runs/${String(run.id)}`;
    return { status: 200, body: { workflow_run_id: run.id, run_url: url, html_url: url } };
  }

  /**
   * A run of the factory at work on `key` in this repo, in `queue` when given, as Actions lists it
   * while its job runs: dispatched as a run of its own would be, and in progress.
   */
  runAtWork(key: string, queue?: string): WorkflowRun {
    this.startWorkflow("factory-events.yml", "main", {
      repo: this.repo,
      number: key,
      try: "1",
      ...(queue ? { queue } : {}),
    });
    const run = this.workflowRuns.at(-1);
    if (!run) throw new Error("No run started.");
    run.status = "in_progress";
    run.startedAt = this.now();
    return run;
  }

  /** The artifacts uploaded so far, by name; an artifact's ID is its place in this list, from 1. */
  private artifactNames(): string[] {
    return this.artifactDir && existsSync(this.artifactDir) ? readdirSync(this.artifactDir).sort() : [];
  }

  private listArtifacts(name: string) {
    const artifacts = this.artifactNames()
      .map((n, i) => ({ id: i + 1, name: n, expired: this.expiredArtifacts.has(n) }))
      .filter((artifact) => !name || artifact.name === name);
    return { status: 200, body: { total_count: artifacts.length, artifacts } };
  }

  private finish(run: WorkflowRun): void {
    run.status = "completed";
    run.conclusion = "cancelled";
  }

  /**
   * A query's answer as GitHub gives it to a token that may read what `mayRead` says: a field it
   * may not read is null, with an error for it beside the data.
   */
  private graphql(body: unknown, viewer: string, mayRead: (permission: string) => boolean): unknown {
    const view = new GraphView(viewer, this.associations, mayRead);
    const answer = this.query(body, view) as Record<string, unknown>;
    return view.errors.length ? { ...answer, errors: [...view.errors] } : answer;
  }

  private query(body: unknown, view: GraphView): unknown {
    const { query, variables } = body as { query: string; variables: Record<string, unknown> };
    const operation = /(?:query|mutation) (\w+)/.exec(query)?.[1];
    const after = variables.after as string | undefined;

    switch (operation) {
      case "FactorySubject": {
        this.firedRead = this.afterRead;
        this.afterRead = undefined;
        const subject = this.subjects.get(variables.number as number);
        if (subject && !view.may(subject.kind === "pr" ? "pull_requests" : "issues")) {
          return { data: { repository: { issueOrPullRequest: null } } };
        }
        return { data: { repository: { issueOrPullRequest: subject ? view.subject(subject) : null } } };
      }
      case "FactoryRetroSources": {
        const subject = this.subjects.get(variables.number as number);
        if (subject?.kind !== "pr") return { data: { repository: { pullRequest: null } } };
        const tickets = subject.closes.flatMap((n) => this.subjects.get(n) ?? []);
        return { data: { repository: { pullRequest: view.retro(subject, tickets) } } };
      }
      case "FactoryTicketHistory": {
        const subject = this.subjects.get(variables.number as number);
        return {
          data: { repository: { issue: subject?.kind === "ticket" ? view.ticketHistory(subject) : null } },
        };
      }
      case "FactoryClosing": {
        const subject = this.subjects.get(variables.number as number);
        const closes = subject?.kind === "pr" ? subject.closes : [];
        return {
          data: {
            repository: {
              pullRequest:
                subject?.kind === "pr"
                  ? {
                      title: subject.title,
                      closingIssuesReferences: { nodes: closes.map((number) => ({ number })) },
                    }
                  : null,
            },
          },
        };
      }
      case "FactoryMoreRetroComments": {
        const subject = [...this.subjects.values()].find((s) => s.nodeId === variables.id);
        return {
          data: { node: subject ? { comments: view.page(subject.comments, after, view.entry) } : null },
        };
      }
      case "FactoryMoreComments": {
        const subject = [...this.subjects.values()].find((s) => s.nodeId === variables.id);
        return {
          data: { node: subject ? { comments: view.page(subject.comments, after, view.comment) } : null },
        };
      }
      case "FactoryMoreReviews": {
        const subject = [...this.subjects.values()].find((s) => s.nodeId === variables.id);
        return {
          data: { node: subject ? { reviews: view.page(subject.reviews, after, view.review) } : null },
        };
      }
      case "FactoryMoreReviewComments": {
        const review = [...this.subjects.values()]
          .flatMap((s) => s.reviews)
          .find((r) => r.nodeId === variables.id);
        return {
          data: { node: review ? { comments: view.page(review.comments, after, view.reviewComment) } : null },
        };
      }
      default:
        return { errors: [{ message: `Unknown operation ${String(operation)}` }] };
    }
  }
}

/** Renders fake state the way GitHub's GraphQL API shows it to `viewer`, 100 items per page. */
class GraphView {
  static readonly PAGE = 100;
  private readonly viewer: string;
  private readonly associations: Map<string, string>;
  private readonly mayRead: (permission: string) => boolean;
  /** The fields the token may not read, as GitHub reports each beside the data. */
  readonly errors: { type: "FORBIDDEN"; message: string }[] = [];

  constructor(viewer: string, associations: Map<string, string>, mayRead: (permission: string) => boolean) {
    this.viewer = viewer;
    this.associations = associations;
    this.mayRead = mayRead;
  }

  /** Whether the token may read what `permission` covers; when not, the error GitHub gives. */
  may(permission: string): boolean {
    if (this.mayRead(permission)) return true;
    this.errors.push({ type: "FORBIDDEN", message: FORBIDDEN });
    return false;
  }

  /** A Commit, which is the repo's contents: null without Contents read. */
  commit<T>(fields: T): T | null {
    return this.may("contents") ? fields : null;
  }

  page<T>(items: T[], after: string | undefined, render: (item: T) => unknown) {
    const start = after ? Number(after) : 0;
    const end = start + GraphView.PAGE;
    return {
      pageInfo: { hasNextPage: end < items.length, endCursor: String(Math.min(end, items.length)) },
      nodes: items.slice(start, end).map(render),
    };
  }

  input = (c: Comment) => ({
    id: c.nodeId,
    databaseId: c.id,
    body: c.body,
    url: c.url,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    viewerDidAuthor: c.author === this.viewer,
    // GraphQL drops the [bot] suffix from an App's login.
    author: { login: c.author.replace(/\[bot\]$/, "") },
  });

  comment = (c: Comment) => ({
    ...this.input(c),
    body: c.body,
    editor: { login: (c.editor ?? c.author).replace(/\[bot\]$/, "") },
  });

  reviewComment = (c: Comment) => ({
    ...this.input(c),
    path: c.path ?? null,
    line: c.line ?? null,
    originalLine: c.line ?? null,
    replyTo: c.replyTo === undefined ? null : { databaseId: c.replyTo },
  });

  review = (r: Review) => ({
    ...this.input(r),
    state: r.state ?? "COMMENTED",
    commit: r.commit ? this.commit({ oid: r.commit }) : null,
    comments: this.page(r.comments, undefined, this.reviewComment),
  });

  /** One of the entries a retro reads: a comment, review or review comment. */
  entry = (c: Comment) => ({
    author: { login: c.author.replace(/\[bot\]$/, "") },
    authorAssociation: this.associations.get(c.author) ?? "NONE",
    viewerDidAuthor: c.author === this.viewer,
    body: c.body,
    createdAt: c.createdAt,
    url: c.url,
  });

  /** A PR as the retro's query reads it, with the tickets it closes. */
  retro(pr: Subject, tickets: Subject[]) {
    const nodes = (items: unknown[]) => this.page(items, undefined, (item) => item);
    const newest = pr.commits.slice(-GraphView.PAGE);
    return {
      id: pr.nodeId,
      number: pr.number,
      title: pr.title,
      body: pr.body,
      url: pr.url,
      state: pr.state,
      createdAt: pr.createdAt,
      headRefName: pr.headRef,
      author: { login: pr.author.replace(/\[bot\]$/, "") },
      authorAssociation: this.associations.get(pr.author) ?? "NONE",
      viewerDidAuthor: pr.author === this.viewer,
      labels: nodes(pr.labels.map((name) => ({ name }))),
      comments: this.page(pr.comments, undefined, this.entry),
      reviews: nodes(
        pr.reviews.map((r) => ({
          ...this.entry(r),
          state: r.state ?? "COMMENTED",
          commit: r.commit ? this.commit({ oid: r.commit }) : null,
          comments: { totalCount: r.comments.length },
        })),
      ),
      // One thread per review comment that isn't a reply, with the replies in it.
      reviewThreads: nodes(
        pr.reviews
          .flatMap((r) => r.comments)
          .filter((c) => c.replyTo === undefined)
          .map((c) => ({
            path: c.path ?? "",
            line: c.line ?? null,
            isResolved: false,
            comments: nodes(
              [c, ...pr.reviews.flatMap((r) => r.comments).filter((reply) => reply.replyTo === c.id)].map(
                this.entry,
              ),
            ),
          })),
      ),
      commits: {
        pageInfo: { hasPreviousPage: pr.commits.length > newest.length },
        nodes: newest.map((c) => ({
          commit: this.commit({
            oid: c.oid,
            messageHeadline: c.message,
            committedDate: c.committedAt,
            parents: { totalCount: c.merge ? 2 : 1 },
            statusCheckRollup: c.ci
              ? {
                  state: c.ci,
                  contexts: nodes(
                    c.checks.map((check) => ({
                      __typename: "CheckRun",
                      name: check.name,
                      conclusion: check.conclusion,
                      detailsUrl: check.url,
                    })),
                  ),
                }
              : null,
          }),
        })),
      },
      closingIssuesReferences: nodes(tickets.map((t) => ({ number: t.number }))),
    };
  }

  /** A ticket as a retro reads it from the ticket tracker. */
  ticketHistory(t: Subject) {
    const nodes = (items: unknown[]) => this.page(items, undefined, (item) => item);
    return {
      id: t.nodeId,
      title: t.title,
      body: t.body,
      author: { login: t.author },
      authorAssociation: this.associations.get(t.author) ?? "NONE",
      url: t.url,
      lastEditedAt: t.lastEditedAt,
      labels: nodes(t.labels.map((name) => ({ name }))),
      comments: this.page(t.comments, undefined, this.entry),
      timelineItems: nodes(t.labelHistory.map(labelItem)),
    };
  }

  subject(subject: Subject) {
    return {
      __typename: subject.kind === "pr" ? "PullRequest" : "Issue",
      id: subject.nodeId,
      url: subject.url,
      state: subject.state,
      title: subject.title,
      body: subject.body,
      createdAt: subject.createdAt,
      author: {
        __typename: subject.author.endsWith("[bot]") ? "Bot" : "User",
        login: subject.author.replace(/\[bot\]$/, ""),
      },
      viewerDidAuthor: subject.author === this.viewer,
      labels: { nodes: subject.labels.map((name) => ({ name })) },
      lastEditedAt: subject.lastEditedAt,
      editor: subject.editor ? { login: subject.editor.replace(/\[bot\]$/, "") } : null,
      ...(subject.kind === "pr"
        ? {
            headRefName: subject.headRef,
            headRefOid: subject.headOid,
            isCrossRepository: subject.fromFork ?? false,
          }
        : {}),
      comments: this.page(subject.comments, undefined, this.comment),
      ...(subject.kind === "pr" ? { reviews: this.page(subject.reviews, undefined, this.review) } : {}),
    };
  }
}

/** A label change as a timeline item. */
const labelItem = (change: LabelChange) => ({
  __typename: change.action === "labeled" ? "LabeledEvent" : "UnlabeledEvent",
  createdAt: change.createdAt,
  actor: { login: change.actor.replace(/\[bot\]$/, "") },
  label: { name: change.label },
});

function verifyJwt(jwt: string): boolean {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  if (!verifier.verify(APP_KEYS.publicKey, Buffer.from(signature, "base64url"))) return false;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; exp: number };
  return claims.iss === CLIENT_ID && claims.exp > Date.now() / 1000;
}

function send(res: ServerResponse, status: number, body: unknown, date: string): void {
  res.writeHead(status, { "content-type": "application/json", date });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text ? (JSON.parse(text) as unknown) : undefined;
}
