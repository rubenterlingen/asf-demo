// A local HTTP server that answers the Jira Cloud REST API v3 calls ASF makes, from in-memory state,
// beside the fake GitHub. Tests set up tickets and people on it, run a job or route an event against
// it, and read the result off it.
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { adfToMarkdown, markdownToAdf, type AdfNode } from "../../lib/adf.ts";
import { TAG_PROPERTY } from "../../lib/jira.ts";
import { readTag } from "../../lib/reply.ts";

export const JIRA_SITE = "rubenterlingen.atlassian.net";
export const JIRA_EMAIL = "asf@serviceaccount.atlassian.com";
export const JIRA_TOKEN = "jira-service-token";
export const JIRA_SECRET = "jira-webhook-secret";
/** The service account the factory acts as. */
export const SERVICE_ID = "service-account-id";

export type JiraUser = {
  accountId: string;
  displayName: string;
  accountType: "atlassian" | "app" | "customer";
  /** Whether the permission scheme gives them Edit issues on the project's tickets. */
  editIssues: boolean;
  groups: string[];
};

export type JiraComment = {
  id: string;
  author: string;
  updateAuthor: string;
  body: AdfNode;
  created: string;
  updated: string;
  properties: { key: string; value: unknown }[];
};

export type JiraHistory = {
  id: string;
  author: string;
  created: string;
  items: { field: string; fromString: string | null; toString: string | null }[];
};

export type JiraIssue = {
  id: string;
  key: string;
  summary: string;
  description: AdfNode | null;
  labels: string[];
  done: boolean;
  reporter: string;
  creator: string;
  created: string;
  issueType: string;
  comments: JiraComment[];
  changelog: JiraHistory[];
};

export class FakeJira {
  readonly issues = new Map<string, JiraIssue>();
  readonly users = new Map<string, JiraUser>();
  /** The project's roles: their names, and the account IDs and groups in each. */
  readonly roles = new Map<string, { id: number; users: string[]; groups: string[] }>();
  /** The writes made, in order, as `<what> <key>`. */
  readonly writes: string[] = [];
  /** Every call, as `<method> <path>`. */
  readonly calls: string[] = [];
  url = "";

  private nextId = 10_000;
  private clock = Date.parse("2026-11-20T10:00:00Z");
  private server = createServer((req, res) => {
    this.handle(req, res).catch((error: unknown) => {
      this.send(res, 500, { errorMessages: [String(error)] });
    });
  });

  constructor() {
    this.addUser({ accountId: SERVICE_ID, displayName: "ASF", accountType: "app", editIssues: true });
    this.addUser({ accountId: "ruben-id", displayName: "Ruben Terlingen" });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** A timestamp later than every earlier one, in Jira's format. */
  now(): string {
    this.clock += 60_000;
    return new Date(this.clock).toISOString().replace("Z", "+0000");
  }

  addUser(user: Partial<JiraUser> & { accountId: string; displayName: string }): JiraUser {
    const full: JiraUser = { accountType: "atlassian", editIssues: true, groups: [], ...user };
    this.users.set(user.accountId, full);
    return full;
  }

  addIssue(
    key: string,
    { summary = `Ticket ${key}`, description = "", labels = [] as string[] } = {},
  ): JiraIssue {
    const issue: JiraIssue = {
      id: String(this.nextId++),
      key,
      summary,
      description: description ? markdownToAdf(description) : null,
      labels: [...labels],
      done: false,
      reporter: "ruben-id",
      creator: "ruben-id",
      created: this.now(),
      issueType: "Task",
      comments: [],
      changelog: [],
    };
    this.issues.set(key, issue);
    return issue;
  }

  issue(key: string): JiraIssue {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`No issue ${key}`);
    return issue;
  }

  /** `author` comments on a ticket, in Markdown. */
  comment(key: string, author: string, markdown: string): JiraComment {
    const now = this.now();
    const comment: JiraComment = {
      id: String(this.nextId++),
      author,
      updateAuthor: author,
      body: markdownToAdf(markdown),
      created: now,
      updated: now,
      properties: [],
    };
    this.issue(key).comments.push(comment);
    return comment;
  }

  /** `actor` adds or removes labels, as the changelog shows it. */
  setLabels(key: string, actor: string, labels: string[]): JiraHistory {
    const issue = this.issue(key);
    const change = this.change(issue, actor, [
      { field: "labels", fromString: issue.labels.join(" "), toString: labels.join(" ") },
    ]);
    issue.labels = [...labels];
    return change;
  }

  /** The factory's comments on a ticket, as people see them: their text, without a tag. */
  replies(key: string): string[] {
    return this.issue(key)
      .comments.filter((c) => c.author === SERVICE_ID && !this.isWorking(c))
      .map((c) => adfToMarkdown(c.body));
  }

  /** The factory's working comments on a ticket, as `<run> <text>`. */
  working(key: string): string[] {
    return this.issue(key).comments.flatMap((c) => {
      const ending = readTag(this.tagOf(c) ?? "");
      return c.author === SERVICE_ID && ending.kind === "working"
        ? [`${ending.run} ${adfToMarkdown(c.body)}`]
        : [];
    });
  }

  /** A comment's hidden tag, from its property. */
  tagOf(comment: JiraComment): string | undefined {
    const value = comment.properties.find((p) => p.key === TAG_PROPERTY)?.value as
      { tag?: string } | undefined;
    return value?.tag;
  }

  private isWorking(comment: JiraComment): boolean {
    return readTag(this.tagOf(comment) ?? "").kind === "working";
  }

  /** A signed webhook delivery's body and headers, as Jira's admin webhook sends them. */
  delivery(payload: unknown, secret = JIRA_SECRET): { body: string; headers: Record<string, string> } {
    const body = JSON.stringify({ timestamp: this.clock, ...(payload as object) });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return {
      body,
      headers: { "x-hub-signature": `sha256=${signature}`, "content-type": "application/json" },
    };
  }

  /** An issue as a webhook carries it. */
  webhookIssue(key: string) {
    const issue = this.issue(key);
    return {
      id: issue.id,
      key,
      self: `https://${JIRA_SITE}/rest/api/2/issue/${issue.id}`,
      fields: { summary: issue.summary, labels: issue.labels, project: { key: key.split("-")[0] } },
    };
  }

  userOf(accountId: string) {
    const user = this.users.get(accountId);
    return user
      ? { accountId, displayName: user.displayName, accountType: user.accountType, active: true }
      : { accountId, displayName: accountId, accountType: "atlassian", active: true };
  }

  private change(issue: JiraIssue, actor: string, items: JiraHistory["items"]): JiraHistory {
    const change = { id: String(this.nextId++), author: actor, created: this.now(), items };
    issue.changelog.push(change);
    return change;
  }

  private send(res: ServerResponse, status: number, body?: unknown): void {
    res.writeHead(status, {
      "content-type": "application/json",
      date: new Date(this.clock).toUTCString(),
    });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }

  private callerOf(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization ?? "";
    const basic = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString("base64")}`;
    return auth === basic || auth === `Bearer ${JIRA_TOKEN}` ? SERVICE_ID : undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    this.calls.push(`${method} ${url.pathname}`);
    const caller = this.callerOf(req);
    if (!caller) {
      this.send(res, 401, { errorMessages: ["Unauthorized"] });
      return;
    }
    const answer = this.route(
      method,
      url.pathname.replace(/^\/rest\/api\/3/, ""),
      url.searchParams,
      body,
      caller,
    );
    this.send(res, answer.status, answer.body);
  }

  private route(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Record<string, unknown>,
    caller: string,
  ): { status: number; body?: unknown } {
    let match: RegExpExecArray | null;
    const notFound = { status: 404, body: { errorMessages: ["Issue does not exist"] } };
    if (method === "GET" && path === "/myself") return { status: 200, body: this.userOf(caller) };

    if (method === "GET" && path === "/user/permission/search") {
      const id = query.get("accountId") ?? "";
      const user = this.users.get(id);
      const key = query.get("issueKey") ?? "";
      if (!this.issues.has(key) || query.get("permissions") !== "EDIT_ISSUES") return notFound;
      return { status: 200, body: user?.editIssues ? [this.userOf(id)] : [] };
    }
    if (method === "GET" && path === "/user") {
      const id = query.get("accountId") ?? "";
      const user = this.users.get(id);
      if (!user) return { status: 404 };
      return {
        status: 200,
        body: {
          ...this.userOf(id),
          groups: { items: user.groups.map((name) => ({ name, groupId: `g-${name}` })) },
        },
      };
    }
    if (method === "GET" && (match = /^\/project\/([A-Z]+)\/role$/.exec(path))) {
      const project = match[1] ?? "";
      return {
        status: 200,
        body: Object.fromEntries(
          [...this.roles].map(([name, role]) => [
            name,
            `${this.url}/rest/api/3/project/${project}/role/${String(role.id)}`,
          ]),
        ),
      };
    }
    if (method === "GET" && (match = /^\/project\/[A-Z]+\/role\/(\d+)$/.exec(path))) {
      const role = [...this.roles.values()].find((r) => String(r.id) === match?.[1]);
      if (!role) return { status: 404 };
      return {
        status: 200,
        body: {
          actors: [
            ...role.users.map((accountId) => ({
              type: "atlassian-user-role-actor",
              actorUser: { accountId },
            })),
            ...role.groups.map((name) => ({
              type: "atlassian-group-role-actor",
              actorGroup: { name, groupId: `g-${name}` },
            })),
          ],
        },
      };
    }
    if (method === "POST" && path === "/comment/list") {
      const ids = new Set((body.ids as number[]).map(String));
      const values = [...this.issues.values()]
        .flatMap((i) => i.comments)
        .filter((c) => ids.has(c.id))
        .map((c) => this.restComment(c, query.get("expand")?.includes("properties") === true));
      return {
        status: 200,
        body: { values, total: values.length, startAt: 0, maxResults: 1000, isLast: true },
      };
    }
    if (method === "POST" && path === "/search/jql") {
      const jql = String(body.jql);
      const label = /labels = "([^"]+)"/.exec(jql)?.[1];
      const issues = [...this.issues.values()]
        .filter((i) => !i.done && (label === undefined || i.labels.includes(label)))
        .map((i) => ({ id: i.id, key: i.key, fields: { summary: i.summary, description: i.description } }));
      return { status: 200, body: { issues, isLast: true } };
    }
    if (method === "POST" && path === "/issue") {
      const fields = body.fields as {
        project: { key: string };
        summary: string;
        description: AdfNode;
        labels: string[];
        issuetype: { name: string };
      };
      const n = [...this.issues.keys()].filter((k) => k.startsWith(`${fields.project.key}-`)).length + 1;
      const key = `${fields.project.key}-${String(n)}`;
      const issue = this.addIssue(key, { summary: fields.summary, labels: fields.labels });
      issue.description = fields.description;
      issue.reporter = caller;
      issue.creator = caller;
      issue.issueType = fields.issuetype.name;
      this.writes.push(`create ${key}`);
      return { status: 201, body: { id: issue.id, key } };
    }

    if (!(match = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)(\/.*)?$/.exec(path))) return { status: 404 };
    const issue = this.issues.get(match[1] ?? "");
    if (!issue) return notFound;
    const rest = match[2] ?? "";
    if (rest === "" && method === "GET") return { status: 200, body: this.restIssue(issue) };
    if (rest === "" && method === "PUT") {
      const update = body.update as { labels?: ({ add: string } | { remove: string })[] } | undefined;
      for (const op of update?.labels ?? []) {
        const labels =
          "add" in op
            ? issue.labels.includes(op.add)
              ? issue.labels
              : [...issue.labels, op.add]
            : issue.labels.filter((l) => l !== op.remove);
        this.writes.push(
          `${"add" in op ? "label+" : "label-"} ${issue.key} ${"add" in op ? op.add : op.remove}`,
        );
        this.setLabels(issue.key, caller, labels);
      }
      const fields = body.fields as { description?: AdfNode } | undefined;
      if (fields?.description) {
        this.change(issue, caller, [{ field: "description", fromString: null, toString: null }]);
        issue.description = fields.description;
        this.writes.push(`body ${issue.key}`);
      }
      return { status: 204 };
    }
    if (rest === "/changelog" && method === "GET") {
      const startAt = Number(query.get("startAt") ?? 0);
      const values = issue.changelog.slice(startAt, startAt + 100).map((h) => ({
        id: h.id,
        author: this.userOf(h.author),
        created: h.created,
        items: h.items,
      }));
      return {
        status: 200,
        body: {
          values,
          startAt,
          total: issue.changelog.length,
          isLast: startAt + 100 >= issue.changelog.length,
        },
      };
    }
    if (rest === "/comment" && method === "GET") {
      const startAt = Number(query.get("startAt") ?? 0);
      const max = Math.min(Number(query.get("maxResults") ?? 50), 100);
      return {
        status: 200,
        body: {
          comments: issue.comments.slice(startAt, startAt + max).map((c) => this.restComment(c, false)),
          startAt,
          maxResults: max,
          total: issue.comments.length,
        },
      };
    }
    if (rest === "/comment" && method === "POST") {
      const now = this.now();
      const comment: JiraComment = {
        id: String(this.nextId++),
        author: caller,
        updateAuthor: caller,
        body: body.body as AdfNode,
        created: now,
        updated: now,
        properties: (body.properties as JiraComment["properties"] | undefined) ?? [],
      };
      issue.comments.push(comment);
      this.writes.push(`comment ${issue.key}`);
      return { status: 201, body: this.restComment(comment, false) };
    }
    if ((match = /^\/comment\/(\d+)$/.exec(rest))) {
      const at = issue.comments.findIndex((c) => c.id === match?.[1]);
      const comment = issue.comments[at];
      if (!comment) return { status: 404, body: { errorMessages: ["Comment not found"] } };
      if (method === "DELETE") {
        issue.comments.splice(at, 1);
        this.writes.push(`delete ${issue.key}`);
        return { status: 204 };
      }
      if (method === "PUT") {
        comment.body = body.body as AdfNode;
        comment.updated = this.now();
        comment.updateAuthor = caller;
        if (body.properties) comment.properties = body.properties as JiraComment["properties"];
        this.writes.push(`edit ${issue.key}`);
        return { status: 200, body: this.restComment(comment, false) };
      }
    }
    return { status: 404 };
  }

  private restIssue(issue: JiraIssue) {
    return {
      id: issue.id,
      key: issue.key,
      fields: {
        summary: issue.summary,
        description: issue.description,
        labels: issue.labels,
        status: { statusCategory: { key: issue.done ? "done" : "indeterminate" } },
        reporter: this.userOf(issue.reporter),
        creator: this.userOf(issue.creator),
        created: issue.created,
      },
    };
  }

  private restComment(comment: JiraComment, properties: boolean) {
    return {
      id: comment.id,
      author: this.userOf(comment.author),
      updateAuthor: this.userOf(comment.updateAuthor),
      body: comment.body,
      created: comment.created,
      updated: comment.updated,
      jsdPublic: true,
      ...(properties ? { properties: comment.properties } : {}),
    };
  }
}
