// A local HTTP server that answers the REST and GraphQL calls ASF makes, from in-memory state.
// Tests set up tickets and PRs on it, run a job against it, and read the result off it.
import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const CLIENT_ID = "Iv23liFakeClientId";
export const INSTALLATION_ID = 77;
export const DISPATCH_TOKEN = "dispatch-token";

/** The App's key pair: tests hand the private key to ASF, the fake checks JWTs with the public one. */
export const APP_KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
export const APP_SLUG = "asf-demo";
export const BOT_LOGIN = `${APP_SLUG}[bot]`;
export const BOT_ID = 4242;

type Reaction = { content: "EYES" | "ROCKET"; by: string };

export type Comment = {
  id: number;
  nodeId: string;
  url: string;
  body: string;
  author: string;
  updatedAt: string;
  reactions: Reaction[];
};

export type Review = Comment & { comments: Comment[] };

export type Subject = {
  number: number;
  url: string;
  kind: "ticket" | "pr";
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
  /** Installation tokens the fake handed out; `false` once expired or revoked. */
  readonly tokens = new Map<string, boolean>();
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

  addSubject(number: number, kind: "ticket" | "pr", headRef?: string): Subject {
    const path = kind === "pr" ? "pull" : "issues";
    const subject: Subject = {
      number,
      url: `https://github.com/${this.repo}/${path}/${String(number)}`,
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
    const comment = this.newComment(
      author,
      body,
      (id) => `${this.subject(number).url}#issuecomment-${String(id)}`,
    );
    if (eyes) comment.reactions.push({ content: "EYES", by: BOT_LOGIN });
    this.subject(number).comments.push(comment);
    return comment;
  }

  review(number: number, author: string, body: string, { eyes = false } = {}): Review {
    const review: Review = {
      ...this.newComment(author, body, (id) => `${this.subject(number).url}#pullrequestreview-${String(id)}`),
      comments: [],
    };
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

  /** Expires every installation token handed out so far, as an hour passing would. */
  expireTokens(): void {
    for (const token of this.tokens.keys()) this.tokens.set(token, false);
  }

  statusComment(number: number): Comment | undefined {
    return this.subject(number).comments.find((c) => c.author === BOT_LOGIN && c.body.includes("asf-status"));
  }

  private newComment(author: string, body: string, url: (id: number) => string): Comment {
    const id = this.nextId++;
    return {
      id,
      nodeId: `C_${String(id)}`,
      url: url(id),
      body,
      author,
      updatedAt: this.now(),
      reactions: [],
    };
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
    const credential = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const path = new URL(req.url ?? "/", this.url).pathname;
    const body = await readBody(req);
    const method = req.method ?? "GET";
    let reply: { status: number; body?: unknown };
    if (credential.split(".").length === 3) {
      reply = verifyJwt(credential)
        ? this.routeApp(method, path)
        : { status: 401, body: { message: "Bad JWT" } };
    } else if (credential === DISPATCH_TOKEN || this.tokens.get(credential)) {
      reply = this.route(method, path, credential, body);
    } else {
      reply = { status: 401, body: { message: "Bad credentials" } };
    }
    send(res, reply.status, reply.body);
  }

  /** Calls made as the App itself, with a JWT. */
  private routeApp(method: string, path: string): { status: number; body?: unknown } {
    if (method === "GET" && path === "/app") return { status: 200, body: { slug: APP_SLUG } };
    if (method === "GET" && path === `/repos/${this.repo}/installation`) {
      return { status: 200, body: { id: INSTALLATION_ID } };
    }
    if (method === "POST" && path === `/app/installations/${String(INSTALLATION_ID)}/access_tokens`) {
      const token = `ghs_${String(this.tokens.size + 1)}`;
      this.tokens.set(token, true);
      return { status: 201, body: { token, expires_at: this.now() } };
    }
    return { status: 404, body: { message: `No fake for ${method} ${path} as the App` } };
  }

  private route(
    method: string,
    rawPath: string,
    token: string,
    body: unknown,
  ): { status: number; body?: unknown } {
    const viewer = token === DISPATCH_TOKEN ? "github-actions[bot]" : BOT_LOGIN;
    const path = decodeURIComponent(rawPath);
    const repo = `/repos/${this.repo}`;
    let match: RegExpExecArray | null;

    if (method === "POST" && path === "/graphql") return { status: 200, body: this.graphql(body, viewer) };
    if (method === "DELETE" && path === "/installation/token") {
      this.tokens.set(token, false);
      return { status: 204 };
    }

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
    const operation = /(?:query|mutation) (\w+)/.exec(query)?.[1];
    const after = variables.after as string | undefined;
    const view = new GraphView(viewer);

    switch (operation) {
      case "AsfSubject": {
        const subject = this.subjects.get(variables.number as number);
        return { data: { repository: { issueOrPullRequest: subject ? view.subject(subject) : null } } };
      }
      case "AsfMoreComments": {
        const subject = [...this.subjects.values()].find((s) => s.nodeId === variables.id);
        return {
          data: { node: subject ? { comments: view.page(subject.comments, after, view.comment) } : null },
        };
      }
      case "AsfMoreReviews": {
        const subject = [...this.subjects.values()].find((s) => s.nodeId === variables.id);
        return {
          data: { node: subject ? { reviews: view.page(subject.reviews, after, view.review) } : null },
        };
      }
      case "AsfMoreReviewComments": {
        const review = [...this.subjects.values()]
          .flatMap((s) => s.reviews)
          .find((r) => r.nodeId === variables.id);
        return {
          data: { node: review ? { comments: view.page(review.comments, after, view.input) } : null },
        };
      }
      case "AsfSwapReaction": {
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
      default:
        return { errors: [{ message: `Unknown operation ${String(operation)}` }] };
    }
  }
}

/** Renders fake state the way GitHub's GraphQL API shows it to `viewer`, 100 items per page. */
class GraphView {
  static readonly PAGE = 100;
  private readonly viewer: string;

  constructor(viewer: string) {
    this.viewer = viewer;
  }

  page<T>(items: T[], after: string | undefined, render: (item: T) => unknown) {
    const start = after ? Number(after) : 0;
    const end = start + GraphView.PAGE;
    return {
      pageInfo: { hasNextPage: end < items.length, endCursor: String(Math.min(end, items.length)) },
      nodes: items.slice(start, end).map(render),
    };
  }

  groups = (reactions: Reaction[]) =>
    (["EYES", "ROCKET"] as const).map((content) => ({
      content,
      viewerHasReacted: reactions.some((r) => r.content === content && r.by === this.viewer),
    }));

  input = (c: Comment) => ({
    id: c.nodeId,
    databaseId: c.id,
    url: c.url,
    updatedAt: c.updatedAt,
    viewerDidAuthor: c.author === this.viewer,
    // GraphQL drops the [bot] suffix from an App's login.
    author: { login: c.author.replace(/\[bot\]$/, "") },
    reactionGroups: this.groups(c.reactions),
  });

  comment = (c: Comment) => ({ ...this.input(c), body: c.body });

  review = (r: Review) => ({ ...this.input(r), comments: this.page(r.comments, undefined, this.input) });

  subject(subject: Subject) {
    return {
      __typename: subject.kind === "pr" ? "PullRequest" : "Issue",
      id: subject.nodeId,
      url: subject.url,
      lastEditedAt: subject.lastEditedAt,
      editor: subject.editor ? { login: subject.editor.replace(/\[bot\]$/, "") } : null,
      reactionGroups: this.groups(subject.reactions),
      ...(subject.kind === "pr" ? { headRefName: subject.headRef } : {}),
      comments: this.page(subject.comments, undefined, this.comment),
      ...(subject.kind === "pr" ? { reviews: this.page(subject.reviews, undefined, this.review) } : {}),
    };
  }
}

function verifyJwt(jwt: string): boolean {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  if (!verifier.verify(APP_KEYS.publicKey, Buffer.from(signature, "base64url"))) return false;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; exp: number };
  return claims.iss === CLIENT_ID && claims.exp > Date.now() / 1000;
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
