// Jira Cloud as a ticket tracker, through its REST API v3 with a service account's API token. Node's
// own modules only: the webhook receiver uses it too.
//
// A service account's token goes through Atlassian's API gateway,
// https://api.atlassian.com/ex/jira/<cloud ID>, never the site's own URL, with Basic auth
// (`email:token`) or as a Bearer token. Text is ADF (lib/adf.ts). A comment's hidden tag
// (lib/reply.ts) is a comment property, which people never see, and a read puts it back at the
// end of the comment's body, so the rest of the factory reads a Jira comment as a GitHub one.
import { adfToMarkdown, markdownToAdf, type AdfNode } from "./adf.ts";
import type { ConversationEntry } from "./conversation.ts";
import type { Input } from "./input.ts";
import { readTag, type Reply } from "./reply.ts";
import type { Entry, LabelChange } from "./retro.ts";
import type { TicketRef, TicketTracker } from "./tracker.ts";

/** A Jira project in ASF's config (lib/trackers.ts). */
export type JiraConfig = {
  kind: "jira";
  /** The site, as `rubenterlingen.atlassian.net`. */
  site: string;
  /** The project's key, as `POR`: its tickets' keys start with it. */
  project: string;
  /**
   * Who may direct the factory, when it isn't everyone with Edit issues on the ticket: the people
   * in this project role, as `Members`, such as for a scheme that grants Edit issues to anyone.
   */
  role?: string;
  /** The issue type a ticket the factory files gets; `Task` by default. */
  issueType?: string;
};

/**
 * The service account's API token, with its email for Basic auth, or alone as a Bearer token;
 * `apiUrl` in place of the API gateway's, for tests.
 */
export type JiraCredentials = { email?: string; token: string; apiUrl?: string };

/**
 * Jira's credentials from the environment: JIRA_API_TOKEN, JIRA_EMAIL (Basic auth when set, a
 * Bearer token when not), and JIRA_API_URL in place of the gateway's URL.
 */
export function jiraCredentialsFromEnv(env: NodeJS.ProcessEnv): JiraCredentials {
  const token = env.JIRA_API_TOKEN;
  if (!token) throw new Error("JIRA_API_TOKEN is not set.");
  return {
    token,
    ...(env.JIRA_EMAIL ? { email: env.JIRA_EMAIL } : {}),
    ...(env.JIRA_API_URL ? { apiUrl: env.JIRA_API_URL } : {}),
  };
}

export class JiraError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** The comment property that holds a comment's hidden tag. */
export const TAG_PROPERTY = "asf";

/** How long one call may take. */
const TIMEOUT_MS = 10_000;

/** A Jira ticket tracker, which also says who the service account is. */
export type JiraTracker = TicketTracker & {
  /** The service account's account ID: its own events are the factory's. */
  accountId(): Promise<string>;
};

type User = { accountId: string; displayName?: string; accountType?: string };
type JiraComment = {
  id: string;
  author?: User;
  updateAuthor?: User;
  body?: AdfNode;
  created: string;
  updated: string;
  properties?: { key: string; value: unknown }[];
};
type Issue = {
  id: string;
  key: string;
  fields: {
    summary: string;
    description?: AdfNode | null;
    labels: string[];
    status?: { statusCategory?: { key: string } };
    reporter?: User | null;
    creator?: User | null;
    created: string;
  };
};
type History = {
  author?: User;
  created: string;
  items: { field: string; fromString: string | null; toString: string | null }[];
};

/** Jira's time, as `2026-11-23T10:00:00.000+0000`, as ISO 8601. */
export const isoTime = (time: string): string =>
  new Date(time.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).toISOString();

const labelsOf = (text: string | null): string[] => (text ?? "").split(/\s+/).filter(Boolean);

/** A body's hidden tag, apart: the text to show as ADF, and the tag for the comment property. */
function splitTag(body: string): { text: string; tag?: string } {
  const ending = readTag(body);
  if (ending.kind === "none") return { text: body };
  return { text: ending.text, tag: body.slice(ending.text.length).trim() };
}

export function connectJira(config: JiraConfig, credentials: JiraCredentials): JiraTracker {
  const browse = (key: string) => `https://${config.site}/browse/${key}`;
  const commentUrl = (key: string, id: string) => `${browse(key)}?focusedCommentId=${id}`;
  const authorization = credentials.email
    ? `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`
    : `Bearer ${credentials.token}`;

  let base: Promise<string> | undefined;
  /** The gateway's URL for the site, by its cloud ID, which the site tells anyone. */
  const apiBase = (): Promise<string> =>
    (base ??= credentials.apiUrl
      ? Promise.resolve(credentials.apiUrl)
      : fetch(`https://${config.site}/_edge/tenant_info`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
          .then(async (response) => {
            if (!response.ok) throw new JiraError(`${config.site} has no cloud ID`, response.status);
            const { cloudId } = (await response.json()) as { cloudId: string };
            return `https://api.atlassian.com/ex/jira/${cloudId}`;
          })
          .catch((error: unknown) => {
            base = undefined;
            throw error;
          }));

  /** One call, and Jira's clock when it answered. */
  async function request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ body: unknown; date: string }> {
    const response = await fetch(`${await apiBase()}/rest/api/3${path}`, {
      method,
      headers: {
        authorization,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new JiraError(
        `${method} ${path}: ${String(response.status)} ${await response.text()}`,
        response.status,
      );
    }
    const text = await response.text();
    return {
      body: text ? (JSON.parse(text) as unknown) : undefined,
      date: new Date(response.headers.get("date") ?? Date.now()).toISOString(),
    };
  }
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> =>
    (await request(method, path, body)).body as T;
  const keyOf = (ticket: TicketRef): string => {
    if (!ticket.key.startsWith(`${config.project}-`)) {
      throw new Error(`Jira project ${config.project} has no ticket '${ticket.key}'.`);
    }
    return encodeURIComponent(ticket.key);
  };
  const gone = (error: unknown) => error instanceof JiraError && error.status === 404;

  let self: Promise<string> | undefined;
  const accountId = (): Promise<string> =>
    (self ??= call<User>("GET", "/myself").then((user) => user.accountId));

  /** Every comment on a ticket, oldest first, and Jira's clock as it answered the first page. */
  async function comments(key: string): Promise<JiraComment[]> {
    const all: JiraComment[] = [];
    for (let startAt = 0; ;) {
      const page = await call<{ comments: JiraComment[]; total: number }>(
        "GET",
        `/issue/${key}/comment?orderBy=created&maxResults=100&startAt=${String(startAt)}`,
      );
      all.push(...page.comments);
      startAt += page.comments.length;
      if (!page.comments.length || startAt >= page.total) return all;
    }
  }

  /** The tags of the service account's comments, by comment ID, from their properties. */
  async function tags(list: JiraComment[]): Promise<Map<string, string>> {
    const tagged = new Map<string, string>();
    const own = await accountId();
    const ids = list.filter((c) => c.author?.accountId === own).map((c) => Number(c.id));
    for (let i = 0; i < ids.length; i += 1000) {
      const page = await call<{ values: JiraComment[] }>(
        "POST",
        "/comment/list?expand=properties&maxResults=1000",
        {
          ids: ids.slice(i, i + 1000),
        },
      );
      for (const comment of page.values) {
        const value = comment.properties?.find((p) => p.key === TAG_PROPERTY)?.value as
          { tag?: unknown } | undefined;
        if (typeof value?.tag === "string") tagged.set(comment.id, value.tag);
      }
    }
    return tagged;
  }

  /** A ticket's changes, oldest first. */
  async function changelog(key: string): Promise<History[]> {
    const all: History[] = [];
    for (let startAt = 0; ;) {
      const page = await call<{ values: History[]; total: number; isLast?: boolean }>(
        "GET",
        `/issue/${key}/changelog?maxResults=100&startAt=${String(startAt)}`,
      );
      all.push(...page.values);
      startAt += page.values.length;
      if (!page.values.length || page.isLast === true || startAt >= page.total) return all;
    }
  }

  async function issue(key: string): Promise<{ body: Issue; date: string }> {
    const fields = "summary,description,labels,status,reporter,creator,created";
    const { body, date } = await request("GET", `/issue/${key}?fields=${fields}`);
    return { body: body as Issue, date };
  }

  /** Who may direct, by account ID: a person, never an app or a customer, with Edit issues on the ticket, or in the configured role. */
  const directs = new Map<string, Promise<boolean>>();
  const mayDirect = (ticket: TicketRef, actor: string): Promise<boolean> => {
    const id = `${ticket.key} ${actor}`;
    let allowed = directs.get(id);
    if (!allowed) {
      allowed = (config.role ? inRole(actor) : mayEdit(keyOf(ticket), actor)).catch((error: unknown) => {
        directs.delete(id);
        throw error;
      });
      directs.set(id, allowed);
    }
    return allowed;
  };
  async function mayEdit(key: string, actor: string): Promise<boolean> {
    const query = `accountId=${encodeURIComponent(actor)}&permissions=EDIT_ISSUES&issueKey=${key}`;
    const users = await call<User[]>("GET", `/user/permission/search?${query}`);
    return users.some((user) => user.accountId === actor && user.accountType === "atlassian");
  }
  let roleActors: Promise<{ users: Set<string>; groups: Set<string> }> | undefined;
  async function inRole(actor: string): Promise<boolean> {
    roleActors ??= (async () => {
      const roles = await call<Record<string, string>>("GET", `/project/${config.project}/role`);
      const url = Object.entries(roles).find(([name]) => name === config.role)?.[1];
      const roleId = url && /\/(\d+)$/.exec(url)?.[1];
      if (!roleId) throw new Error(`Jira project ${config.project} has no role '${config.role ?? ""}'.`);
      type Actor = { actorUser?: { accountId: string }; actorGroup?: { groupId?: string; name?: string } };
      const role = await call<{ actors?: Actor[] }>("GET", `/project/${config.project}/role/${roleId}`);
      const actors = role.actors ?? [];
      return {
        users: new Set(actors.flatMap((a) => (a.actorUser ? [a.actorUser.accountId] : []))),
        groups: new Set(
          actors.flatMap((a) => [a.actorGroup?.groupId, a.actorGroup?.name].filter((g) => g !== undefined)),
        ),
      };
    })();
    const { users, groups } = await roleActors;
    type Groups = { groups?: { items?: { groupId?: string; name?: string }[] } };
    const user = await call<User & Groups>(
      "GET",
      `/user?accountId=${encodeURIComponent(actor)}&expand=groups`,
    );
    if (user.accountType !== "atlassian") return false;
    return (
      users.has(actor) ||
      (user.groups?.items ?? []).some((g) =>
        [g.groupId, g.name].some((name) => name !== undefined && groups.has(name)),
      )
    );
  }

  /** A comment's body as the factory reads it: Markdown, and its tag back at its end. */
  const bodyOf = (comment: JiraComment, tagged: Map<string, string>): string => {
    const text = adfToMarkdown(comment.body);
    const tag = tagged.get(comment.id);
    return tag ? `${text}\n\n${tag}` : text;
  };
  const nameOf = (user: User | null | undefined): string => user?.displayName ?? user?.accountId ?? "ghost";

  /** The labels' changes, oldest first. */
  const labelChanges = (history: History[]): LabelChange[] =>
    history.flatMap((change) =>
      change.items
        .filter((item) => item.field === "labels")
        .flatMap((item) => {
          const from = labelsOf(item.fromString);
          const to = labelsOf(item.toString);
          const at = isoTime(change.created);
          const actor = nameOf(change.author);
          return [
            ...to
              .filter((l) => !from.includes(l))
              .map((label) => ({ action: "added" as const, label, actor, createdAt: at })),
            ...from
              .filter((l) => !to.includes(l))
              .map((label) => ({ action: "removed" as const, label, actor, createdAt: at })),
          ];
        }),
    );

  /** The last change to the ticket's title or body. */
  const lastEdit = (history: History[]): History | undefined =>
    history
      .filter((change) => change.items.some((i) => i.field === "description" || i.field === "summary"))
      .at(-1);

  const tracker: JiraTracker = {
    accountId,
    mayDirect,

    async read(ticket) {
      const key = keyOf(ticket);
      const { body: found, date } = await issue(key);
      const list = await comments(key);
      const tagged = await tags(list);
      const own = await accountId();
      const edit = lastEdit(await changelog(key));
      const direct = (user: User | null | undefined) =>
        user && user.accountId !== own ? mayDirect(ticket, user.accountId) : Promise.resolve(false);

      const inputs: Input[] = [];
      const replies: Reply[] = [];
      const conversation: ConversationEntry[] = [
        {
          kind: "ticket body",
          author: nameOf(found.fields.reporter ?? found.fields.creator),
          byApp: (found.fields.creator ?? found.fields.reporter)?.accountId === own,
          mayDirect: await direct(found.fields.reporter),
          createdAt: isoTime(found.fields.created),
          url: browse(found.key),
          body: adfToMarkdown(found.fields.description),
          title: found.fields.summary,
        },
      ];
      for (const comment of list) {
        const byApp = comment.author?.accountId === own;
        const allowed = await direct(comment.author);
        const body = bodyOf(comment, tagged);
        const url = commentUrl(found.key, comment.id);
        const createdAt = isoTime(comment.created);
        if (byApp) replies.push({ body, createdAt, commentId: Number(comment.id) });
        else if (allowed) {
          inputs.push({
            id: comment.id,
            nodeId: comment.id,
            url,
            createdAt,
            updatedAt: isoTime(comment.updated),
          });
        }
        conversation.push({
          kind: "comment",
          author: nameOf(comment.author),
          byApp,
          mayDirect: !byApp && allowed,
          createdAt,
          url,
          body,
        });
      }
      return {
        kind: "ticket",
        open: found.fields.status?.statusCategory?.key !== "done",
        labels: found.fields.labels,
        headRef: undefined,
        fromFork: false,
        snapshot: {
          subject: {
            nodeId: found.id,
            url: browse(found.key),
            editedAt: edit ? isoTime(edit.created) : null,
            humanEdit: await direct(edit?.author),
          },
          comments: inputs,
          reviews: [],
          reviewComments: [],
        },
        replies,
        conversation,
        readAt: date,
      };
    },

    async comment(ticket, body) {
      const { text, tag } = splitTag(body);
      const made = await call<{ id: string }>("POST", `/issue/${keyOf(ticket)}/comment`, {
        body: markdownToAdf(text),
        ...(tag ? { properties: [{ key: TAG_PROPERTY, value: { tag } }] } : {}),
      });
      return Number(made.id);
    },

    async updateComment(ticket, id, body) {
      const { text, tag } = splitTag(body);
      try {
        await call("PUT", `/issue/${keyOf(ticket)}/comment/${String(id)}?notifyUsers=false`, {
          body: markdownToAdf(text),
          ...(tag ? { properties: [{ key: TAG_PROPERTY, value: { tag } }] } : {}),
        });
        return true;
      } catch (error) {
        if (gone(error)) return false;
        throw error;
      }
    },

    async deleteComment(ticket, id) {
      try {
        await call("DELETE", `/issue/${keyOf(ticket)}/comment/${String(id)}`);
      } catch (error) {
        if (!gone(error)) throw error;
      }
    },

    async addLabel(ticket, label) {
      await call("PUT", `/issue/${keyOf(ticket)}`, { update: { labels: [{ add: label }] } });
    },

    // Jira has no remove that says whether the label was there: a read first, so of two callers
    // at once, only one that reads before the other's removal takes it.
    async removeLabel(ticket, label) {
      const key = keyOf(ticket);
      const { fields } = await call<{ fields: { labels: string[] } }>("GET", `/issue/${key}?fields=labels`);
      if (!fields.labels.includes(label)) return false;
      await call("PUT", `/issue/${key}`, { update: { labels: [{ remove: label }] } });
      return true;
    },

    async editBody(ticket, body) {
      await call("PUT", `/issue/${keyOf(ticket)}`, { fields: { description: markdownToAdf(body) } });
    },

    async readHistory(ticket) {
      const key = keyOf(ticket);
      const { body: found } = await issue(key);
      const list = await comments(key);
      const tagged = await tags(list);
      const own = await accountId();
      const history = await changelog(key);
      // Jira has no author association: a person who may direct counts as the repo's member.
      const association = async (user: User | null | undefined) =>
        user && user.accountId !== own && (await mayDirect(ticket, user.accountId)) ? "MEMBER" : "NONE";
      const entries: Entry[] = [];
      for (const comment of list) {
        entries.push({
          author: nameOf(comment.author),
          association: await association(comment.author),
          byApp: comment.author?.accountId === own,
          body: bodyOf(comment, tagged),
          createdAt: isoTime(comment.created),
          url: commentUrl(found.key, comment.id),
        });
      }
      const edit = lastEdit(history);
      return {
        title: found.fields.summary,
        body: adfToMarkdown(found.fields.description),
        author: nameOf(found.fields.reporter),
        association: await association(found.fields.reporter),
        url: browse(found.key),
        lastEditedAt: edit ? isoTime(edit.created) : null,
        labels: found.fields.labels,
        comments: entries,
        labelHistory: labelChanges(history),
        labelHistoryCut: false,
      };
    },

    async create(repo, ticket) {
      const made = await call<{ key: string }>("POST", "/issue", {
        fields: {
          project: { key: config.project },
          issuetype: { name: config.issueType ?? "Task" },
          summary: ticket.title,
          description: markdownToAdf(ticket.body),
          labels: ticket.labels,
        },
      });
      return { repo, key: made.key };
    },

    async openTickets(repo, label) {
      const jql = `project = "${config.project}" AND labels = "${label}" AND statusCategory != Done ORDER BY created DESC`;
      const found = await call<{ issues: Issue[] }>("POST", "/search/jql", {
        jql,
        fields: ["summary", "description"],
        maxResults: 100,
      });
      return found.issues.map((i) => ({
        ticket: { repo, key: i.key },
        title: i.fields.summary,
        body: adfToMarkdown(i.fields.description),
        url: browse(i.key),
      }));
    },

    reference: (ticket) => `[${ticket.key}](${browse(ticket.key)})`,
  };
  return tracker;
}
