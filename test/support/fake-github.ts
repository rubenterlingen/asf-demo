// A local HTTP server that answers the REST and GraphQL calls ASF makes, from in-memory state.
// Tests set up tickets and PRs on it, run a job against it, and read the result off it.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const APP_TOKEN = "app-token";
export const DISPATCH_TOKEN = "dispatch-token";
export const APP_SLUG = "asf-demo";
export const BOT_LOGIN = `${APP_SLUG}[bot]`;
export const BOT_ID = 4242;

type Reaction = { content: "EYES" | "ROCKET"; by: string };

export type Comment = {
  id: number;
  nodeId: string;
  body: string;
  author: string;
  updatedAt: string;
  reactions: Reaction[];
};

export type Review = Comment & { comments: Comment[] };

export type Subject = {
  number: number;
  kind: "issue" | "pr";
  nodeId: string;
  headRef?: string;
  lastEditedAt: string | null;
  editor: string | null;
  labels: string[];
  reactions: Reaction[];
  comments: Comment[];
  reviews: Review[];
};

export type Dispatch = { repo: string; event_type: string; client_payload: Record<string, unknown> };

export class FakeGitHub {
  readonly subjects = new Map<number, Subject>();
  /** Roles per login, as GitHub's collaborator permission endpoint reports them. */
  readonly roles = new Map<string, string>();
  readonly dispatches: Dispatch[] = [];
  url = "";

  private nextId = 1000;
  private clock = Date.parse("2026-11-20T10:00:00Z");
  private server = createServer((req, res) => {
    this.handle(req, res).catch((error: unknown) => {
      send(res, 500, { message: String(error) });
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
  now(): string {
    this.clock += 60_000;
    return new Date(this.clock).toISOString();
  }

  addSubject(number: number, kind: "issue" | "pr", headRef?: string): Subject {
    const subject: Subject = {
      number,
      kind,
      nodeId: `S_${String(number)}`,
      headRef,
      lastEditedAt: null,
      editor: null,
      labels: [],
      reactions: [],
      comments: [],
      reviews: [],
    };
    this.subjects.set(number, subject);
    return subject;
  }

  subject(number: number): Subject {
    const subject = this.subjects.get(number);
    if (!subject) throw new Error(`No subject #${String(number)}`);
    return subject;
  }

  comment(number: number, author: string, body: string, { eyes = false } = {}): Comment {
    const comment = this.newComment(author, body);
    if (eyes) comment.reactions.push({ content: "EYES", by: BOT_LOGIN });
    this.subject(number).comments.push(comment);
    return comment;
  }

  review(number: number, author: string, body: string, { eyes = false } = {}): Review {
    const review: Review = { ...this.newComment(author, body), comments: [] };
    if (eyes) review.reactions.push({ content: "EYES", by: BOT_LOGIN });
    this.subject(number).reviews.push(review);
    return review;
  }

  editBody(number: number, editor: string, { eyes = false } = {}): void {
    const subject = this.subject(number);
    subject.lastEditedAt = this.now();
    subject.editor = editor;
    if (eyes) subject.reactions.push({ content: "EYES", by: BOT_LOGIN });
  }

  statusComment(number: number): Comment | undefined {
    return this.subject(number).comments.find((c) => c.author === BOT_LOGIN && c.body.includes("asf-status"));
  }

  private newComment(author: string, body: string): Comment {
    const id = this.nextId++;
    return { id, nodeId: `C_${String(id)}`, body, author, updatedAt: this.now(), reactions: [] };
  }

  private findComment(id: number): Comment | undefined {
    for (const subject of this.subjects.values()) {
      const found = subject.comments.find((c) => c.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private findReactable(nodeId: string): { reactions: Reaction[] } | undefined {
    for (const subject of this.subjects.values()) {
      if (subject.nodeId === nodeId) return subject;
      const items = [...subject.comments, ...subject.reviews, ...subject.reviews.flatMap((r) => r.comments)];
      const found = items.find((item) => item.nodeId === nodeId);
      if (found) return found;
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const reply =
      token === APP_TOKEN || token === DISPATCH_TOKEN
        ? this.route(
            req.method ?? "GET",
            new URL(req.url ?? "/", this.url).pathname,
            token,
            await readBody(req),
          )
        : { status: 401, body: { message: "Bad credentials" } };
    send(res, reply.status, reply.body);
  }

  private route(
    method: string,
    rawPath: string,
    token: string,
    body: unknown,
  ): { status: number; body?: unknown } {
    const viewer = token === APP_TOKEN ? BOT_LOGIN : "github-actions[bot]";
    const path = decodeURIComponent(rawPath);
    const repo = `/repos/${this.repo}`;
    let match: RegExpExecArray | null;

    if (method === "POST" && path === "/graphql") return { status: 200, body: this.graphql(body, viewer) };

    if (method === "GET" && (match = /^\/users\/(.+)$/.exec(path))) {
      return match[1] === BOT_LOGIN ? { status: 200, body: { id: BOT_ID } } : { status: 404, body: {} };
    }
    if (method === "GET" && (match = /^\/repos\/[^/]+\/[^/]+\/collaborators\/(.+)\/permission$/.exec(path))) {
      const role = this.roles.get(match[1] ?? "");
      return role
        ? { status: 200, body: { role_name: role } }
        : { status: 404, body: { message: "Not Found" } };
    }
    if (method === "POST" && (match = /^\/repos\/([^/]+\/[^/]+)\/dispatches$/.exec(path))) {
      if (token !== DISPATCH_TOKEN) return { status: 403, body: { message: "Wrong token" } };
      this.dispatches.push({ repo: match[1] ?? "", ...(body as Omit<Dispatch, "repo">) });
      return { status: 204 };
    }
    if ((match = new RegExp(`^${repo}/issues/comments/(\\d+)$`).exec(path))) {
      const comment = this.findComment(Number(match[1]));
      if (!comment) return { status: 404, body: {} };
      if (method === "PATCH") {
        comment.body = (body as { body: string }).body;
        comment.updatedAt = this.now();
      }
      return { status: 200, body: { id: comment.id, body: comment.body } };
    }
    if (method === "POST" && (match = new RegExp(`^${repo}/issues/(\\d+)/comments$`).exec(path))) {
      const comment = this.comment(Number(match[1]), viewer, (body as { body: string }).body);
      return { status: 201, body: { id: comment.id, body: comment.body } };
    }
    if ((match = new RegExp(`^${repo}/issues/(\\d+)/labels(?:/(.+))?$`).exec(path))) {
      const subject = this.subjects.get(Number(match[1]));
      if (!subject) return { status: 404, body: {} };
      const name = match[2];
      if (method === "POST") {
        for (const label of (body as { labels: string[] }).labels) {
          if (!subject.labels.includes(label)) subject.labels.push(label);
        }
      } else if (method === "DELETE" && name) {
        if (!subject.labels.includes(name)) return { status: 404, body: { message: "Label does not exist" } };
        subject.labels = subject.labels.filter((label) => label !== name);
      }
      return { status: 200, body: subject.labels.map((label) => ({ name: label })) };
    }
    return { status: 404, body: { message: `No fake for ${method} ${path}` } };
  }

  private graphql(body: unknown, viewer: string): unknown {
    const { query, variables } = body as { query: string; variables: Record<string, unknown> };
    if (query.includes("query AsfSubject")) {
      const subject = this.subjects.get(variables.number as number);
      if (!subject) return { data: { repository: { issueOrPullRequest: null } } };
      return { data: { repository: { issueOrPullRequest: this.subjectNode(subject, viewer) } } };
    }
    if (query.includes("mutation AsfSwapReaction")) {
      const target = this.findReactable(variables.id as string);
      if (!target)
        return {
          errors: [
            { message: `Could not resolve to a node with the global id of '${String(variables.id)}'` },
          ],
        };
      target.reactions = target.reactions.filter((r) => !(r.content === "EYES" && r.by === viewer));
      if (!target.reactions.some((r) => r.content === "ROCKET" && r.by === viewer)) {
        target.reactions.push({ content: "ROCKET", by: viewer });
      }
      return {
        data: { removeReaction: { clientMutationId: null }, addReaction: { clientMutationId: null } },
      };
    }
    return { errors: [{ message: "Unknown operation" }] };
  }

  private subjectNode(subject: Subject, viewer: string): unknown {
    const groups = (reactions: Reaction[]) =>
      (["EYES", "ROCKET"] as const).map((content) => ({
        content,
        viewerHasReacted: reactions.some((r) => r.content === content && r.by === viewer),
      }));
    const node = (c: Comment) => ({
      id: c.nodeId,
      databaseId: c.id,
      updatedAt: c.updatedAt,
      viewerDidAuthor: c.author === viewer,
      // GraphQL drops the [bot] suffix from an App's login.
      author: { login: c.author.replace(/\[bot\]$/, "") },
      reactionGroups: groups(c.reactions),
    });
    return {
      __typename: subject.kind === "pr" ? "PullRequest" : "Issue",
      id: subject.nodeId,
      lastEditedAt: subject.lastEditedAt,
      editor: subject.editor ? { login: subject.editor.replace(/\[bot\]$/, "") } : null,
      reactionGroups: groups(subject.reactions),
      ...(subject.kind === "pr" ? { headRefName: subject.headRef } : {}),
      comments: { nodes: subject.comments.map((c) => ({ ...node(c), body: c.body })) },
      ...(subject.kind === "pr"
        ? {
            reviews: {
              nodes: subject.reviews.map((r) => ({ ...node(r), comments: { nodes: r.comments.map(node) } })),
            },
          }
        : {}),
    };
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text ? (JSON.parse(text) as unknown) : undefined;
}
