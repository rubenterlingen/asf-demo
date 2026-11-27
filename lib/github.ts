// The only module that talks to GitHub. Its methods are what ASF does, not HTTP verbs.
import { createSign } from "node:crypto";
import type { ConversationEntry } from "./conversation.ts";
import type { Input } from "./input.ts";
import type { Redis } from "./lock.ts";
import type { Entry, PrSources } from "./retro.ts";
import { GITHUB_KEY, repoPath, type SubjectRef, type TargetRepo } from "./subject.ts";
import type { SubjectView, TicketHistory, TicketQuery, TicketTracker } from "./tracker.ts";

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Roles that may direct the factory: triage or higher. */
const DIRECTING_ROLES = new Set(["admin", "maintain", "write", "triage"]);

/** The statuses of a workflow run that hasn't completed, as the runs API filters on them. */
const ACTIVE_STATUSES = ["requested", "waiting", "pending", "queued", "in_progress"];

/** Whether a workflow run's status says Actions hasn't completed it. */
export const isActiveStatus = (status: string): boolean => ACTIVE_STATUSES.includes(status);

/** The App's own account, as it appears on comments and commits. */
export const appLogin = (slug: string): string => `${slug}[bot]`;

/** How long one call may take before it counts as failed, so a hung call can't outlast the receiver. */
const TIMEOUT_MS = 10_000;
/** An artifact's zip, which a retro downloads on its runner, may take longer. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

function api(apiUrl: string, credential: string) {
  /** One call's response, which failed with a GitHubError unless GitHub answered ok. */
  async function send(
    method: string,
    path: string,
    body?: unknown,
    version = "2022-11-28",
    timeoutMs = TIMEOUT_MS,
  ): Promise<Response> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${credential}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": version,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new GitHubError(
        `${method} ${path}: ${String(response.status)} ${await response.text()}`,
        response.status,
      );
    }
    return response;
  }

  /** One call, and GitHub's clock when it answered. */
  async function request(
    method: string,
    path: string,
    body?: unknown,
    version?: string,
  ): Promise<{ body: unknown; date: string }> {
    const response = await send(method, path, body, version);
    return {
      body: response.status === 204 ? undefined : await response.json(),
      date: new Date(response.headers.get("date") ?? Date.now()).toISOString(),
    };
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await request(method, path, body)).body as T;
  }

  /** A file GitHub serves, such as an artifact's zip: fetch follows its redirect to storage. */
  async function download(path: string): Promise<Buffer> {
    return Buffer.from(
      await (await send("GET", path, undefined, undefined, DOWNLOAD_TIMEOUT_MS)).arrayBuffer(),
    );
  }

  /** A query's data, and GitHub's clock when it answered. */
  async function graphqlAt(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<{ data: unknown; date: string }> {
    const { body, date } = await request("POST", "/graphql", { query, variables });
    const result = body as { data: unknown; errors?: { message: string }[] };
    if (result.errors?.length) throw new GitHubError(result.errors.map((e) => e.message).join("; "), 200);
    return { data: result.data, date };
  }

  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    return (await graphqlAt(query, variables)).data as T;
  }

  return { call, download, graphql, graphqlAt, request };
}

/** A JWT that proves the caller is the App, valid for 9 minutes. */
function appJwt(clientId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: clientId })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url");
  return `${unsigned}.${signature}`;
}

/** The App's slug per API and App: it never changes, so a warm receiver asks for it once. */
const slugs = new Map<string, Promise<string>>();

function appSlug(app: ReturnType<typeof api>, apiUrl: string, clientId: string): Promise<string> {
  const key = `${apiUrl} ${clientId}`;
  let slug = slugs.get(key);
  if (!slug) {
    slug = app.call<{ slug: string }>("GET", "/app").then((r) => r.slug);
    slug.catch(() => slugs.delete(key));
    slugs.set(key, slug);
  }
  return slug;
}

/**
 * Creates an installation token for one target repo, and connects with it. A webhook delivery
 * names its installation; without it, the repo's installation is looked up. `permissions` limits
 * the token to fewer than the App's own.
 */
export async function connectAsApp(options: {
  apiUrl: string;
  clientId: string;
  privateKey: string;
  repo: TargetRepo;
  installationId?: number;
  permissions?: Permissions;
}): Promise<{ gh: GitHub; token: string; login: string }> {
  const app = api(options.apiUrl, appJwt(options.clientId, options.privateKey));
  const mint = async () => {
    const id =
      options.installationId ??
      (await app.call<{ id: number }>("GET", `/repos/${repoPath(options.repo)}/installation`)).id;
    return app.call<{ token: string }>("POST", `/app/installations/${String(id)}/access_tokens`, {
      repositories: [options.repo.name],
      ...(options.permissions ? { permissions: options.permissions } : {}),
    });
  };
  const [slug, minted] = await Promise.allSettled([appSlug(app, options.apiUrl, options.clientId), mint()]);
  if (slug.status === "rejected") {
    // Revoked here, as the caller never gets the token.
    if (minted.status === "fulfilled") {
      await connect({ apiUrl: options.apiUrl, token: minted.value.token })
        .revokeToken()
        .catch(() => undefined);
    }
    throw slug.reason;
  }
  if (minted.status === "rejected") throw minted.reason;
  const { token } = minted.value;
  return { gh: connect({ apiUrl: options.apiUrl, token }), token, login: appLogin(slug.value) };
}

export type GitHub = ReturnType<typeof connect>;

/** An installation token's permissions, as `{ issues: "write" }`. */
export type Permissions = Record<string, "read" | "write">;

/** ASF's own repo, as owner/name, where the task workflows run, and a client for it. */
export type Asf = {
  gh: GitHub;
  repo: string;
  /** Where the runs on the sandbox route are listed (lib/sandbox-runs.ts); without it, only Actions' runs count. */
  redis?: Redis;
};

/** An issue or PR as GitHub's API names it: by its number. */
export type IssueRef = { repo: TargetRepo; number: number };

/** The subject as GitHub names it; a key that isn't a GitHub number, as Jira's `POR-1`, throws. */
export function issueRef(subject: SubjectRef): IssueRef {
  if (!GITHUB_KEY.test(subject.key)) {
    throw new Error(`GitHub Issues has no ticket '${subject.key}': its keys are issue numbers.`);
  }
  return { repo: subject.repo, number: Number(subject.key) };
}

/** An issue or PR as the rest of the factory names it: by its number, as its key. */
export const subjectOf = (ref: IssueRef): SubjectRef => ({ repo: ref.repo, key: String(ref.number) });

export function connect({ apiUrl, token }: { apiUrl: string; token: string }) {
  const { call, download, graphql, graphqlAt, request } = api(apiUrl, token);
  const issuePath = (subject: IssueRef) =>
    `/repos/${repoPath(subject.repo)}/issues/${String(subject.number)}`;

  async function allPages<T>(first: Page<T>, next: (after: string) => Promise<Page<T>>): Promise<T[]> {
    const nodes = [...first.nodes];
    let page = first;
    while (page.pageInfo.hasNextPage && page.pageInfo.endCursor) {
      page = await next(page.pageInfo.endCursor);
      nodes.push(...page.nodes);
    }
    return nodes;
  }

  async function readComments(subject: SubjectNode): Promise<InputNode[]> {
    return allPages(subject.comments, async (after) => {
      const data = await graphql<{ node: { comments: Page<InputNode> } }>(MORE_COMMENTS, {
        id: subject.id,
        after,
      });
      return data.node.comments;
    });
  }

  async function readReviews(
    subject: SubjectNode,
  ): Promise<{ reviews: ReviewNode[]; reviewComments: InputNode[] }> {
    if (!subject.reviews) return { reviews: [], reviewComments: [] };
    const reviews = await allPages(subject.reviews, async (after) => {
      const data = await graphql<{ node: { reviews: Page<ReviewNode> } }>(MORE_REVIEWS, {
        id: subject.id,
        after,
      });
      return data.node.reviews;
    });
    const reviewComments: InputNode[] = [];
    for (const review of reviews) {
      reviewComments.push(
        ...(await allPages(review.comments, async (after) => {
          const data = await graphql<{ node: { comments: Page<InputNode> } }>(MORE_REVIEW_COMMENTS, {
            id: review.id,
            after,
          });
          return data.node.comments;
        })),
      );
    }
    return { reviews, reviewComments };
  }

  /** The subject's body, comments, reviews and review comments, each with whether its author may direct. */
  async function conversationOf(
    subject: SubjectNode,
    comments: InputNode[],
    reviews: ReviewNode[],
    reviewComments: InputNode[],
    mayDirect: (login: string | undefined) => boolean | Promise<boolean>,
  ): Promise<ConversationEntry[]> {
    const entry = async (
      kind: ConversationEntry["kind"],
      node: Pick<InputNode, "author" | "viewerDidAuthor" | "createdAt" | "url" | "body">,
      extra: Partial<ConversationEntry> = {},
    ): Promise<ConversationEntry> => ({
      kind,
      author: node.author?.login ?? "ghost",
      byApp: node.viewerDidAuthor,
      mayDirect: !node.viewerDidAuthor && (await mayDirect(node.author?.login)),
      createdAt: node.createdAt,
      url: node.url,
      body: node.body,
      ...extra,
    });
    const list = [
      await entry(subject.__typename === "PullRequest" ? "PR body" : "ticket body", subject, {
        title: subject.title,
      }),
    ];
    for (const node of comments) list.push(await entry("comment", node));
    for (const node of reviews) {
      const decision = DECISIONS[node.state];
      list.push(
        await entry("review", node, {
          ...(decision ? { decision } : {}),
          ...(node.commit ? { commit: node.commit.oid } : {}),
        }),
      );
    }
    for (const node of reviewComments) {
      const line = node.line ?? node.originalLine ?? null;
      list.push(
        await entry("review comment", node, { thread: { id: threadOf(node), path: node.path ?? "", line } }),
      );
    }
    return list;
  }

  /** A PR's or ticket's comments, as a retro reads them, page by page. */
  async function allComments(node: { id: string; comments: Page<EntryNode> }): Promise<Entry[]> {
    const nodes = await allPages(node.comments, async (after) => {
      const more = await graphql<{ node: { comments: Page<EntryNode> } }>(MORE_RETRO_COMMENTS, {
        id: node.id,
        after,
      });
      return more.node.comments;
    });
    return nodes.map(toEntry);
  }

  /** mayDirect's answers, per repo and login. */
  const roles = new Map<string, Promise<boolean>>();

  const client = {
    /** Whether `login` may direct the factory on `repo`: triage or higher. */
    mayDirect(repo: TargetRepo, login: string): Promise<boolean> {
      const key = `${repoPath(repo)} ${login}`;
      let allowed = roles.get(key);
      if (!allowed) {
        allowed = call<{ role_name: string }>(
          "GET",
          `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
        ).then(
          (r) => DIRECTING_ROLES.has(r.role_name),
          (error: unknown) => {
            if (error instanceof GitHubError && error.status === 404) return false;
            throw error;
          },
        );
        roles.set(key, allowed);
      }
      return allowed;
    },

    async readSubject(ref: IssueRef): Promise<SubjectView> {
      const { data, date } = await graphqlAt(SUBJECT_QUERY, {
        owner: ref.repo.owner,
        name: ref.repo.name,
        number: ref.number,
      });
      const subject = (data as { repository: { issueOrPullRequest: SubjectNode | null } }).repository
        .issueOrPullRequest;
      if (!subject) throw new GitHubError(`${repoPath(ref.repo)}#${String(ref.number)} doesn't exist`, 404);

      const mayDirect = (login: string | undefined) => (login ? client.mayDirect(ref.repo, login) : false);
      /** The human input among `nodes`; with `inThreads`, review comments, each in its thread. */
      const humanInput = async (nodes: InputNode[], inThreads = false): Promise<Input[]> => {
        const inputs: Input[] = [];
        for (const node of nodes) {
          if (node.viewerDidAuthor || !(await mayDirect(node.author?.login))) continue;
          const thread = inThreads ? threadOf(node) : undefined;
          inputs.push({
            id: String(node.databaseId),
            nodeId: node.id,
            url: node.url,
            createdAt: node.createdAt,
            updatedAt: node.updatedAt,
            ...(thread === undefined ? {} : { thread }),
          });
        }
        return inputs;
      };

      const comments = await readComments(subject);
      const read = await readReviews(subject);
      const { reviewComments } = read;
      // A review that only comments and has no body, as GitHub wraps one comment or a reply in a
      // thread, says nothing beyond its comments. One that approves or requests changes decides.
      const reviews = read.reviews.filter((review) => review.body.trim() || review.state !== "COMMENTED");
      return {
        kind: subject.__typename === "PullRequest" ? "pr" : "ticket",
        open: subject.state === "OPEN",
        labels: subject.labels.nodes.map((label) => label.name),
        headRef: subject.headRefName,
        fromFork: subject.isCrossRepository ?? false,
        snapshot: {
          subject: {
            nodeId: subject.id,
            url: subject.url,
            editedAt: subject.lastEditedAt,
            humanEdit: await mayDirect(subject.editor?.login),
          },
          comments: await humanInput(comments),
          reviews: (await humanInput(reviews)).map((input) => {
            const decision = DECISIONS[reviews.find((r) => String(r.databaseId) === input.id)?.state ?? ""];
            return decision ? { ...input, decision } : input;
          }),
          reviewComments: await humanInput(reviewComments, true),
        },
        replies: [
          ...comments
            .filter((node) => node.viewerDidAuthor)
            .map((node) => ({ body: node.body, createdAt: node.createdAt, commentId: node.databaseId })),
          ...reviews
            .filter((node) => node.viewerDidAuthor)
            .map((node) => ({ body: node.body, createdAt: node.createdAt })),
          ...reviewComments
            .filter((node) => node.viewerDidAuthor)
            .map((node) => ({
              body: node.body,
              createdAt: node.createdAt,
              commentId: node.databaseId,
              thread: threadOf(node),
            })),
        ],
        conversation: await conversationOf(subject, comments, reviews, reviewComments, mayDirect),
        readAt: date,
      };
    },

    /**
     * A PR as a retro looks back on it, with the keys of the tickets it closes. Its comments are
     * read in full; the other lists up to 100 each (the newest 100 commits), and `truncated` names
     * those with more.
     */
    async readRetroSources(ref: IssueRef): Promise<PrSources> {
      const data = await graphql<{ repository: { pullRequest: RetroNode | null } }>(RETRO_QUERY, {
        owner: ref.repo.owner,
        name: ref.repo.name,
        number: ref.number,
      });
      const pr = data.repository.pullRequest;
      if (!pr) throw new GitHubError(`${repoPath(ref.repo)}#${String(ref.number)} isn't a PR`, 404);
      const truncated: string[] = [];
      const noteTruncated = (list: { pageInfo: { hasNextPage: boolean } }, name: string) => {
        if (list.pageInfo.hasNextPage) truncated.push(name);
      };
      noteTruncated(pr.reviews, "reviews");
      noteTruncated(pr.reviewThreads, "review threads");
      if (pr.commits.pageInfo.hasPreviousPage) truncated.push("commits: only the newest 100 are in");
      noteTruncated(pr.closingIssuesReferences, "tickets it closes");
      return {
        number: pr.number,
        title: pr.title,
        body: pr.body,
        url: pr.url,
        state: pr.state,
        createdAt: pr.createdAt,
        author: pr.author?.login ?? "ghost",
        association: pr.authorAssociation,
        headRef: pr.headRefName,
        labels: pr.labels.nodes.map((label) => label.name),
        comments: await allComments(pr),
        reviews: pr.reviews.nodes.map((review) => ({
          ...toEntry(review),
          state: review.state,
          commit: review.commit?.oid ?? null,
          comments: review.comments.totalCount,
        })),
        threads: pr.reviewThreads.nodes.map((thread) => {
          noteTruncated(thread.comments, `comments of the thread on ${thread.path}`);
          return {
            path: thread.path,
            line: thread.line,
            resolved: thread.isResolved,
            comments: thread.comments.nodes.map(toEntry),
          };
        }),
        commits: pr.commits.nodes.map(({ commit }) => {
          if (commit.statusCheckRollup) {
            noteTruncated(commit.statusCheckRollup.contexts, `checks of ${commit.oid}`);
          }
          return {
            oid: commit.oid,
            message: commit.messageHeadline,
            committedAt: commit.committedDate,
            merge: commit.parents.totalCount > 1,
            ci: commit.statusCheckRollup?.state ?? null,
            checks: (commit.statusCheckRollup?.contexts.nodes ?? []).map((check) =>
              check.__typename === "CheckRun"
                ? { name: check.name, result: check.conclusion ?? "PENDING", url: check.detailsUrl }
                : { name: check.context, result: check.state, url: check.targetUrl },
            ),
          };
        }),
        closes: pr.closingIssuesReferences.nodes.map((ticket) => String(ticket.number)),
        truncated,
      };
    },

    /**
     * A PR's title, and the keys of the tickets it closes by GitHub's closing references, up to 10:
     * what it names its tickets by (lib/trackers.ts ticketsOfPr).
     */
    async closingOf(ref: IssueRef): Promise<{ title: string; closes: string[] }> {
      const data = await graphql<{
        repository: {
          pullRequest: { title: string; closingIssuesReferences: Nodes<{ number: number }> } | null;
        };
      }>(CLOSING_QUERY, { owner: ref.repo.owner, name: ref.repo.name, number: ref.number });
      const pr = data.repository.pullRequest;
      return {
        title: pr?.title ?? "",
        closes: pr?.closingIssuesReferences.nodes.map((t) => String(t.number)) ?? [],
      };
    },

    /**
     * A ticket as a retro looks back on it: its comments in full, with their authors' association,
     * and up to 100 label changes; `labelHistoryCut` when it has more.
     */
    async readTicketHistory(ref: IssueRef): Promise<TicketHistory> {
      const data = await graphql<{ repository: { issue: TicketNode | null } }>(TICKET_HISTORY_QUERY, {
        owner: ref.repo.owner,
        name: ref.repo.name,
        number: ref.number,
      });
      const ticket = data.repository.issue;
      if (!ticket) throw new GitHubError(`${repoPath(ref.repo)}#${String(ref.number)} isn't a ticket`, 404);
      return {
        title: ticket.title,
        body: ticket.body,
        author: ticket.author?.login ?? "ghost",
        association: ticket.authorAssociation,
        url: ticket.url,
        lastEditedAt: ticket.lastEditedAt,
        labels: ticket.labels.nodes.map((label) => label.name),
        comments: await allComments(ticket),
        labelHistory: ticket.timelineItems.nodes.map((item) => ({
          action: item.__typename === "LabeledEvent" ? ("added" as const) : ("removed" as const),
          label: item.label.name,
          actor: item.actor?.login ?? "ghost",
          createdAt: item.createdAt,
        })),
        labelHistoryCut: ticket.timelineItems.pageInfo.hasNextPage,
      };
    },

    async userId(login: string): Promise<number> {
      return (await call<{ id: number }>("GET", `/users/${encodeURIComponent(login)}`)).id;
    },

    /**
     * Posts a comment on the subject, or with `thread` a reply in that review thread of a PR, by
     * its first comment's ID; returns the new comment's ID.
     */
    async createComment(subject: IssueRef, body: string, thread?: number): Promise<number> {
      const path =
        thread === undefined
          ? `${issuePath(subject)}/comments`
          : `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/comments/${String(thread)}/replies`;
      return (await call<{ id: number }>("POST", path, { body })).id;
    },

    /**
     * Replaces a comment's body, a review comment's with `thread`, the review thread it is in;
     * false when the comment is gone.
     */
    async updateComment(repo: TargetRepo, id: number, body: string, thread?: number): Promise<boolean> {
      try {
        await call("PATCH", commentPath(repo, id, thread), { body });
        return true;
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return false;
        throw error;
      }
    },

    /** Deletes a comment, a review comment's with `thread`; one that's gone already is fine. */
    async deleteComment(repo: TargetRepo, id: number, thread?: number): Promise<void> {
      try {
        await call("DELETE", commentPath(repo, id, thread));
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
      }
    },

    /**
     * The comments on a subject updated at or after `since`, oldest first, up to 100; and GitHub's
     * clock when it answered.
     */
    async commentsSince(
      subject: IssueRef,
      since: string,
    ): Promise<{ comments: CommentEntry[]; readAt: string }> {
      type Rest = { id: number; body: string; user: { login: string } | null; created_at: string };
      const query = `since=${encodeURIComponent(since)}&per_page=100`;
      const { body, date } = await request("GET", `${issuePath(subject)}/comments?${query}`);
      const comments = (body as Rest[]).map((c) => ({
        id: c.id,
        author: c.user?.login ?? "ghost",
        body: c.body,
        createdAt: c.created_at,
      }));
      return { comments, readAt: date };
    },

    /** When `label` was last added to a subject, by GitHub's clock; undefined when the last 20 labels added to it don't have it. */
    async labeledAt(subject: IssueRef, label: string): Promise<string | undefined> {
      type Labeled = { createdAt: string; label: { name: string } };
      const data = await graphql<{
        repository: { issueOrPullRequest: { timelineItems: { nodes: Labeled[] } } | null };
      }>(LABELED_QUERY, {
        owner: subject.repo.owner,
        name: subject.repo.name,
        number: subject.number,
      });
      return data.repository.issueOrPullRequest?.timelineItems.nodes
        .filter((node) => node.label.name === label)
        .at(-1)?.createdAt;
    },

    async labels(subject: IssueRef): Promise<string[]> {
      const labels = await call<{ name: string }[]>("GET", `${issuePath(subject)}/labels`);
      return labels.map((label) => label.name);
    },

    async addLabel(subject: IssueRef, label: string): Promise<void> {
      await call("POST", `${issuePath(subject)}/labels`, { labels: [label] });
    },

    /**
     * Removes a label; a label that isn't there is fine. Returns whether this call removed it, so
     * of two callers at once only one takes it.
     */
    async removeLabel(subject: IssueRef, label: string): Promise<boolean> {
      try {
        await call("DELETE", `${issuePath(subject)}/labels/${encodeURIComponent(label)}`);
        return true;
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        return false;
      }
    },

    /** The login a person's token acts as. */
    async viewerLogin(): Promise<string> {
      return (await call<{ login: string }>("GET", "/user")).login;
    },

    /** Makes label `name` in `repo`, unless it's there. */
    async ensureLabel(repo: TargetRepo, name: string, color: string, description: string): Promise<void> {
      try {
        await call("GET", `/repos/${repoPath(repo)}/labels/${encodeURIComponent(name)}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        await call("POST", `/repos/${repoPath(repo)}/labels`, { name, color, description });
      }
    },

    /** Opens a ticket with `labels`. */
    async openTicket(
      repo: TargetRepo,
      ticket: { title: string; body: string; labels: string[] },
    ): Promise<{ id: number; number: number; url: string; createdAt: string }> {
      type Rest = { id: number; number: number; html_url: string; created_at: string };
      const opened = await call<Rest>("POST", `/repos/${repoPath(repo)}/issues`, ticket);
      return { id: opened.id, number: opened.number, url: opened.html_url, createdAt: opened.created_at };
    },

    /** Makes issue `child`, by its REST id, a sub-issue of `parent`: Issues write is enough. */
    async addSubIssue(parent: IssueRef, child: number): Promise<void> {
      await call("POST", `${issuePath(parent)}/sub_issues`, { sub_issue_id: child });
    },

    /** The open tickets in `repo` with `label`, newest first, up to 100. */
    async openTicketsWith(
      repo: TargetRepo,
      label: string,
    ): Promise<{ number: number; title: string; body: string; url: string }[]> {
      type Rest = {
        number: number;
        title: string;
        body: string | null;
        html_url: string;
        pull_request?: unknown;
      };
      const query = `state=open&labels=${encodeURIComponent(label)}&per_page=100`;
      const tickets = await call<Rest[]>("GET", `/repos/${repoPath(repo)}/issues?${query}`);
      return tickets
        .filter((t) => t.pull_request === undefined)
        .map((t) => ({ number: t.number, title: t.title, body: t.body ?? "", url: t.html_url }));
    },

    /**
     * The tickets in `repo` that match `query`, newest first, up to 100: GitHub filters by label
     * and state, and the text is matched here, in the title or body, whatever its case.
     */
    async findTickets(
      repo: TargetRepo,
      query: TicketQuery,
    ): Promise<
      { number: number; title: string; body: string; url: string; open: boolean; labels: string[] }[]
    > {
      type Rest = {
        number: number;
        title: string;
        body: string | null;
        html_url: string;
        state: string;
        labels: { name: string }[];
        pull_request?: unknown;
      };
      const state = query.open === undefined ? "all" : query.open ? "open" : "closed";
      const label = query.label === undefined ? "" : `&labels=${encodeURIComponent(query.label)}`;
      const found = await call<Rest[]>(
        "GET",
        `/repos/${repoPath(repo)}/issues?state=${state}${label}&per_page=100`,
      );
      const text = query.text?.toLowerCase();
      return found
        .filter((t) => t.pull_request === undefined)
        .filter((t) => text === undefined || `${t.title}\n${t.body ?? ""}`.toLowerCase().includes(text))
        .map((t) => ({
          number: t.number,
          title: t.title,
          body: t.body ?? "",
          url: t.html_url,
          open: t.state === "open",
          labels: t.labels.map((l) => l.name),
        }));
    },

    /** The open PRs in `repo`, up to 100. */
    async openPulls(repo: TargetRepo): Promise<Pull[]> {
      const pulls = await call<RestPull[]>("GET", `/repos/${repoPath(repo)}/pulls?state=open&per_page=100`);
      return pulls.map(restPull);
    },

    /** Closes a ticket as completed or not planned; one that's closed already is fine. */
    async closeTicket(subject: IssueRef, reason: "completed" | "not_planned"): Promise<void> {
      await call("PATCH", issuePath(subject), { state: "closed", state_reason: reason });
    },

    /** Posts a comment, and returns it as GitHub made it. */
    async addComment(subject: IssueRef, body: string): Promise<CommentEntry> {
      return restComment(await call<RestComment>("POST", `${issuePath(subject)}/comments`, { body }));
    },

    /** The tickets opened in `repo` at or after `since`, open and closed, up to the newest 100 updated. */
    async ticketsSince(repo: TargetRepo, since: string): Promise<Ticket[]> {
      type Rest = RestComment & {
        number: number;
        html_url: string;
        state: string;
        labels: { name: string }[];
        pull_request?: unknown;
      };
      const query = `state=all&since=${encodeURIComponent(since)}&per_page=100`;
      const tickets = await call<Rest[]>("GET", `/repos/${repoPath(repo)}/issues?${query}`);
      return tickets
        .filter((t) => t.pull_request === undefined && Date.parse(t.created_at) >= Date.parse(since))
        .map((t) => ({
          ...restComment(t),
          number: t.number,
          url: t.html_url,
          open: t.state === "open",
          labels: t.labels.map((label) => label.name),
        }));
    },

    /** The labels added to and taken off a subject, oldest first, up to 100 events. */
    async labelChanges(subject: IssueRef): Promise<LabelEvent[]> {
      type Rest = {
        event: string;
        label?: { name: string };
        actor: { login: string } | null;
        created_at: string;
      };
      const events = await call<Rest[]>("GET", `${issuePath(subject)}/events?per_page=100`);
      return events.flatMap((e) =>
        (e.event === "labeled" || e.event === "unlabeled") && e.label
          ? [
              {
                action: e.event,
                label: e.label.name,
                actor: e.actor?.login ?? "ghost",
                createdAt: e.created_at,
              },
            ]
          : [],
      );
    },

    /** The PRs from `branch` in `repo`, open and closed. */
    async pullsFrom(repo: TargetRepo, branch: string): Promise<Pull[]> {
      const head = encodeURIComponent(`${repo.owner}:${branch}`);
      const pulls = await call<RestPull[]>("GET", `/repos/${repoPath(repo)}/pulls?head=${head}&state=all`);
      return pulls.map(restPull);
    },

    /** The branch a repo's PRs merge into by default. */
    async defaultBranch(repo: TargetRepo): Promise<string> {
      return (await call<{ default_branch: string }>("GET", `/repos/${repoPath(repo)}`)).default_branch;
    },

    /** Opens a PR from `head` into `base`, and returns its number. */
    async openPull(
      repo: TargetRepo,
      pull: { title: string; body: string; head: string; base: string },
    ): Promise<number> {
      return (await call<{ number: number }>("POST", `/repos/${repoPath(repo)}/pulls`, pull)).number;
    },

    /** Replaces a ticket's body; on a PR, its description. */
    async editBody(subject: IssueRef, body: string): Promise<void> {
      await call("PATCH", issuePath(subject), { body });
    },

    async editPullBody(subject: IssueRef, body: string): Promise<void> {
      await call("PATCH", `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}`, { body });
    },

    async pull(subject: IssueRef): Promise<Pull> {
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}`;
      return restPull(await call<RestPull>("GET", path));
    },

    /** A PR's commits, oldest first, up to 100. */
    async pullCommits(subject: IssueRef): Promise<{ oid: string; message: string }[]> {
      type Rest = { sha: string; commit: { message: string } };
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/commits?per_page=100`;
      return (await call<Rest[]>("GET", path)).map((c) => ({ oid: c.sha, message: c.commit.message }));
    },

    /**
     * Posts a review on a PR, at `commit`, with event COMMENT: it says what it found, and never
     * approves or blocks. Each inline comment is on a line the PR adds or changes. Returns its ID.
     */
    async postReview(
      subject: IssueRef,
      review: { commit: string; body: string; comments: { path: string; line: number; body: string }[] },
    ): Promise<number> {
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/reviews`;
      const comments = review.comments.map((c) => ({ ...c, side: "RIGHT" }));
      const posted = { commit_id: review.commit, event: "COMMENT", body: review.body, comments };
      return (await call<{ id: number }>("POST", path, posted)).id;
    },

    /** Closes a PR without merging it. */
    async closePull(subject: IssueRef): Promise<void> {
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}`;
      await call("PATCH", path, { state: "closed" });
    },

    /** Deletes a branch; one that's gone already is fine. */
    async deleteBranch(repo: TargetRepo, branch: string): Promise<void> {
      try {
        await call("DELETE", `/repos/${repoPath(repo)}/git/refs/heads/${branch}`);
      } catch (error) {
        if (!(error instanceof GitHubError && (error.status === 404 || error.status === 422))) throw error;
      }
    },

    /** A PR's reviews, oldest first, up to 100; a review's time is when it was submitted. */
    async reviews(subject: IssueRef): Promise<CommentEntry[]> {
      type Rest = { id: number; body: string | null; user: { login: string } | null; submitted_at: string };
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/reviews?per_page=100`;
      return (await call<Rest[]>("GET", path)).map((r) => ({
        id: r.id,
        author: r.user?.login ?? "ghost",
        body: r.body ?? "",
        createdAt: r.submitted_at,
      }));
    },

    /** A PR's review comments, oldest first, up to 100. */
    async reviewComments(subject: IssueRef): Promise<ReviewComment[]> {
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/comments?per_page=100`;
      return (await call<RestReviewComment[]>("GET", path)).map(restReviewComment);
    },

    /** Replies in the thread of review comment `id` on a PR. */
    async replyInThread(subject: IssueRef, id: number, body: string): Promise<ReviewComment> {
      const path = `/repos/${repoPath(subject.repo)}/pulls/${String(subject.number)}/comments/${String(id)}/replies`;
      return restReviewComment(await call<RestReviewComment>("POST", path, { body }));
    },

    /** When someone other than `exceptLogin` last pushed to `branch`, in ms; undefined when no one did lately. */
    async lastPushAt(repo: TargetRepo, branch: string, exceptLogin: string): Promise<number | undefined> {
      type Activity = { timestamp: string; activity_type: string; actor: { login: string } | null };
      const ref = encodeURIComponent(`refs/heads/${branch}`);
      const activities = await call<Activity[]>(
        "GET",
        `/repos/${repoPath(repo)}/activity?ref=${ref}&per_page=100`,
      );
      const times = activities
        .filter((a) => ["push", "force_push"].includes(a.activity_type) && a.actor?.login !== exceptLogin)
        .map((a) => Date.parse(a.timestamp));
      return times.length ? Math.max(...times) : undefined;
    },

    /** Revokes the installation token this client uses. */
    async revokeToken(): Promise<void> {
      await call("DELETE", "/installation/token");
    },

    /**
     * Every workflow run in `repo` that hasn't completed, asked for by status, page by page, so a
     * busy repo's completed runs never push an active one out of the answer.
     */
    async activeRuns(repo: string): Promise<{ id: number; attempt: number; title: string }[]> {
      type RunPage = { workflow_runs: { id: number; run_attempt: number; display_title: string }[] };
      const byStatus = await Promise.all(
        ACTIVE_STATUSES.map(async (status) => {
          const runs: RunPage["workflow_runs"] = [];
          for (let page = 1; ; page++) {
            const path = `/repos/${repo}/actions/runs?status=${status}&per_page=100&page=${String(page)}`;
            const { workflow_runs } = await call<RunPage>("GET", path);
            runs.push(...workflow_runs);
            if (workflow_runs.length < 100) return runs;
          }
        }),
      );
      // A run that moved on between two of the calls shows up twice.
      const runs = new Map(byStatus.flat().map((run) => [run.id, run]));
      return [...runs.values()].map((run) => ({
        id: run.id,
        attempt: run.run_attempt,
        title: run.display_title,
      }));
    },

    /**
     * Starts `.github/workflows/<file>` in `repo` on `ref`: the new run's ID, which API version
     * 2026-03-10 returns, or none when GitHub answers without it; and GitHub's clock then.
     */
    async startWorkflow(
      repo: string,
      file: string,
      ref: string,
      inputs: Record<string, string>,
    ): Promise<{ runId: number | undefined; at: string }> {
      const path = `/repos/${repo}/actions/workflows/${file}/dispatches`;
      const { body, date } = await request("POST", path, { ref, inputs }, "2026-03-10");
      return { runId: (body as { workflow_run_id?: number } | undefined)?.workflow_run_id, at: date };
    },

    /** The runs of `.github/workflows/<file>` in `repo` created at or after `since`, newest first. */
    async runsSince(repo: string, file: string, since: string): Promise<{ id: number; title: string }[]> {
      type RunPage = { workflow_runs: { id: number; display_title: string }[] };
      const query = `created=${encodeURIComponent(`>=${since}`)}&per_page=100`;
      const { workflow_runs } = await call<RunPage>(
        "GET",
        `/repos/${repo}/actions/workflows/${file}/runs?${query}`,
      );
      return workflow_runs.map((run) => ({ id: run.id, title: run.display_title }));
    },

    /** The zip of `repo`'s artifact `name`; undefined when there is none, or it expired. */
    async downloadArtifact(repo: string, name: string): Promise<Buffer | undefined> {
      type Artifacts = { artifacts: { id: number; expired: boolean }[] };
      const query = `name=${encodeURIComponent(name)}&per_page=1`;
      const { artifacts } = await call<Artifacts>("GET", `/repos/${repo}/actions/artifacts?${query}`);
      const [artifact] = artifacts;
      if (!artifact || artifact.expired) return undefined;
      try {
        return await download(`/repos/${repo}/actions/artifacts/${String(artifact.id)}/zip`);
      } catch (error) {
        // Expired or deleted since the listing.
        if (error instanceof GitHubError && [404, 410].includes(error.status)) return undefined;
        throw error;
      }
    },

    /**
     * One workflow run: its latest attempt, its run-name (`title`), its workflow file's `path`, its
     * status, when its latest attempt started; and GitHub's clock then.
     */
    async workflowRun(
      repo: string,
      id: number,
    ): Promise<{
      id: number;
      attempt: number;
      title: string;
      path: string;
      status: string;
      startedAt: string;
      readAt: string;
    }> {
      type Run = {
        run_attempt: number;
        display_title: string;
        path: string;
        status: string;
        run_started_at: string;
      };
      const { body, date } = await request("GET", `/repos/${repo}/actions/runs/${String(id)}`);
      const run = body as Run;
      return {
        id,
        attempt: run.run_attempt,
        title: run.display_title,
        path: run.path,
        status: run.status,
        startedAt: run.run_started_at,
        readAt: date,
      };
    },

    /** The logs of a completed run's jobs, one after the other. */
    async runLog(repo: string, id: number): Promise<string> {
      const { jobs } = await call<{ jobs: { id: number }[] }>(
        "GET",
        `/repos/${repo}/actions/runs/${String(id)}/jobs?per_page=100`,
      );
      const logs = [];
      for (const job of jobs) {
        logs.push((await download(`/repos/${repo}/actions/jobs/${String(job.id)}/logs`)).toString("utf8"));
      }
      return logs.join("\n");
    },

    async cancelRun(repo: string, id: number): Promise<void> {
      await call("POST", `/repos/${repo}/actions/runs/${String(id)}/cancel`);
    },
  };
  return client;
}

/** The descriptions of the labels a ticket can be filed with, for a repo that lacks them. */
const LABEL_DESCRIPTIONS: Partial<Record<string, string>> = { retro: "A retro's proposal" };

/**
 * GitHub Issues as the ticket tracker: a ticket's key is its issue number. A PR's comments and
 * labels are its issue's too, so a reply on a PR goes through this same tracker.
 */
export function githubIssues(gh: GitHub): TicketTracker {
  const issue = issueRef;
  return {
    read: async (ticket) => gh.readSubject(issue(ticket)),
    mayDirect: async (ticket, login) => gh.mayDirect(issue(ticket).repo, login),
    comment: async (ticket, body) => gh.createComment(issue(ticket), body),
    updateComment: async (ticket, id, body) => gh.updateComment(issue(ticket).repo, id, body),
    deleteComment: async (ticket, id) => gh.deleteComment(issue(ticket).repo, id),
    addLabel: async (ticket, label) => gh.addLabel(issue(ticket), label),
    removeLabel: async (ticket, label) => gh.removeLabel(issue(ticket), label),
    editBody: async (ticket, body) => gh.editBody(issue(ticket), body),
    readHistory: async (ticket) => gh.readTicketHistory(issue(ticket)),
    create: async (repo, { parent, ...ticket }) => {
      for (const label of ticket.labels)
        await gh.ensureLabel(repo, label, "ededed", LABEL_DESCRIPTIONS[label] ?? "");
      const opened = await gh.openTicket(repo, ticket);
      if (parent) await gh.addSubIssue(issue(parent), opened.id);
      return { repo, key: String(opened.number) };
    },
    find: async (repo, query) =>
      (await gh.findTickets(repo, query)).map((t) => ({
        ticket: { repo, key: String(t.number) },
        title: t.title,
        body: t.body,
        url: t.url,
        open: t.open,
        labels: t.labels,
      })),
    openTickets: async (repo, label) =>
      (await gh.openTicketsWith(repo, label)).map((t) => ({
        ticket: { repo, key: String(t.number) },
        title: t.title,
        body: t.body,
        url: t.url,
      })),
    reference: (ticket, from) =>
      `${repoPath(ticket.repo) === repoPath(from) ? "" : repoPath(ticket.repo)}#${ticket.key}`,
  };
}

/** A comment as the REST API lists it: a retro's entry's author, body and time, and its ID. */
export type CommentEntry = Pick<Entry, "author" | "body" | "createdAt"> & { id: number };

type RestComment = { id: number; body: string | null; user: { login: string } | null; created_at: string };
const restComment = (c: RestComment): CommentEntry => ({
  id: c.id,
  author: c.user?.login ?? "ghost",
  body: c.body ?? "",
  createdAt: c.created_at,
});

/** A ticket as the REST API lists it, with its body's author and time. */
export type Ticket = CommentEntry & { number: number; url: string; open: boolean; labels: string[] };

/** A label added to (`labeled`) or taken off (`unlabeled`) a subject, by `actor`. */
export type LabelEvent = { action: "labeled" | "unlabeled"; label: string; actor: string; createdAt: string };

/** A PR as the REST API shows it. `closedAt` is null while it's open. */
export type Pull = {
  number: number;
  url: string;
  open: boolean;
  merged: boolean;
  headRef: string;
  /** The head branch's newest commit. */
  headOid: string;
  /** The branch it merges into. */
  base: string;
  body: string;
  createdAt: string;
  closedAt: string | null;
};
type RestPull = {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
  body: string | null;
  created_at: string;
  closed_at: string | null;
};
const restPull = (p: RestPull): Pull => ({
  number: p.number,
  url: p.html_url,
  open: p.state === "open",
  merged: p.merged_at !== null,
  headRef: p.head.ref,
  headOid: p.head.sha,
  base: p.base.ref,
  body: p.body ?? "",
  createdAt: p.created_at,
  closedAt: p.closed_at,
});

/** A review comment: `inReplyTo` names the first comment of its thread, `reviewId` its review. */
export type ReviewComment = CommentEntry & { inReplyTo?: number; reviewId?: number };
type RestReviewComment = RestComment & { in_reply_to_id?: number; pull_request_review_id?: number | null };
const restReviewComment = (c: RestReviewComment): ReviewComment => ({
  ...restComment(c),
  ...(c.in_reply_to_id ? { inReplyTo: c.in_reply_to_id } : {}),
  ...(c.pull_request_review_id ? { reviewId: c.pull_request_review_id } : {}),
});

type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type InputNode = {
  id: string;
  url: string;
  body: string;
  databaseId: number;
  createdAt: string;
  updatedAt: string;
  viewerDidAuthor: boolean;
  author: { login: string } | null;
  /** A review comment that replies in a thread: the thread's first comment. */
  replyTo?: { databaseId: number } | null;
  /** A review comment's file and line; the line is null once a push moved the code away. */
  path?: string;
  line?: number | null;
  originalLine?: number | null;
};
type ReviewNode = InputNode & { state: string; commit: { oid: string } | null; comments: Page<InputNode> };

/** What a review's state decides, as the input list names it. */
const DECISIONS: Partial<Record<string, NonNullable<Input["decision"]>>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
};

/** A review comment's thread, by its first comment's ID: the one it replies to, or its own. */
const threadOf = (node: InputNode): number => node.replyTo?.databaseId ?? node.databaseId;

/** A comment's REST path: a review comment's when it is in a review `thread`. */
const commentPath = (repo: TargetRepo, id: number, thread?: number): string =>
  `/repos/${repoPath(repo)}/${thread === undefined ? "issues" : "pulls"}/comments/${String(id)}`;
type SubjectNode = {
  __typename: "Issue" | "PullRequest";
  id: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  labels: { nodes: { name: string }[] };
  headRefName?: string;
  isCrossRepository?: boolean;
  title: string;
  body: string;
  createdAt: string;
  author: { login: string } | null;
  viewerDidAuthor: boolean;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  comments: Page<InputNode>;
  reviews?: Page<ReviewNode>;
};

type EntryNode = {
  author: { login: string } | null;
  authorAssociation: string;
  viewerDidAuthor: boolean;
  body: string;
  createdAt: string;
  url: string;
};
/** A list as a read returned it: whether it had more than that. */
type Nodes<T> = { pageInfo: { hasNextPage: boolean }; nodes: T[] };
type CheckNode =
  | { __typename: "CheckRun"; name: string; conclusion: string | null; detailsUrl: string | null }
  | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null };
type TicketNode = {
  id: string;
  title: string;
  body: string;
  author: { login: string } | null;
  authorAssociation: string;
  url: string;
  lastEditedAt: string | null;
  labels: { nodes: { name: string }[] };
  comments: Page<EntryNode>;
  timelineItems: Nodes<{
    __typename: "LabeledEvent" | "UnlabeledEvent";
    createdAt: string;
    actor: { login: string } | null;
    label: { name: string };
  }>;
};
type RetroNode = {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  author: { login: string } | null;
  authorAssociation: string;
  headRefName: string;
  labels: { nodes: { name: string }[] };
  comments: Page<EntryNode>;
  reviews: Nodes<
    EntryNode & { state: string; commit: { oid: string } | null; comments: { totalCount: number } }
  >;
  reviewThreads: Nodes<{
    path: string;
    line: number | null;
    isResolved: boolean;
    comments: Nodes<EntryNode>;
  }>;
  commits: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: {
      commit: {
        oid: string;
        messageHeadline: string;
        committedDate: string;
        parents: { totalCount: number };
        statusCheckRollup: { state: string; contexts: Nodes<CheckNode> } | null;
      };
    }[];
  };
  closingIssuesReferences: Nodes<{ number: number }>;
};

const toEntry = (node: EntryNode): Entry => ({
  author: node.author?.login ?? "ghost",
  association: node.authorAssociation,
  byApp: node.viewerDidAuthor,
  body: node.body,
  createdAt: node.createdAt,
  url: node.url,
});

const PAGE = "pageInfo { hasNextPage endCursor }";
const INPUT = "id databaseId url body createdAt updatedAt viewerDidAuthor author { login }";
const COMMENTS = `${PAGE} nodes { ${INPUT} }`;
const REVIEW_COMMENT = `${INPUT} replyTo { databaseId } path line originalLine`;
const REVIEWS = `${PAGE} nodes { ${INPUT} state commit { oid } comments(first: 100) { ${PAGE} nodes { ${REVIEW_COMMENT} } } }`;
const SUBJECT =
  "id url state title body createdAt author { login } viewerDidAuthor labels(first: 100) { nodes { name } } lastEditedAt editor { login }";

const SUBJECT_QUERY = `query AsfSubject($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { ${SUBJECT} comments(first: 100) { ${COMMENTS} } }
      ... on PullRequest { ${SUBJECT} headRefName isCrossRepository
        comments(first: 100) { ${COMMENTS} } reviews(first: 100) { ${REVIEWS} } }
    }
  }
}`;

/** The last 20 labels added: the canary's label is the newest of them. */
const LABELED_QUERY = `query AsfLabeled($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue { timelineItems(last: 20, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } }
      ... on PullRequest { timelineItems(last: 20, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } }
    }
  }
}`;

const MORE_COMMENTS = `query AsfMoreComments($id: ID!, $after: String!) {
  node(id: $id) {
    ... on Issue { comments(first: 100, after: $after) { ${COMMENTS} } }
    ... on PullRequest { comments(first: 100, after: $after) { ${COMMENTS} } }
  }
}`;

const MORE_REVIEWS = `query AsfMoreReviews($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequest { reviews(first: 100, after: $after) { ${REVIEWS} } } }
}`;

const MORE_REVIEW_COMMENTS = `query AsfMoreReviewComments($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequestReview { comments(first: 100, after: $after) { ${PAGE} nodes { ${REVIEW_COMMENT} } } } }
}`;

const ENTRY = "author { login } authorAssociation viewerDidAuthor body createdAt url";
/** Whether a list has more than a read returned, for one that isn't paged on. */
const HAS_MORE = "pageInfo { hasNextPage }";
const LABEL_CHANGE = "createdAt actor { login } label { name }";

const RETRO_QUERY = `query AsfRetroSources($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number title body url state createdAt headRefName author { login } authorAssociation
      labels(first: 100) { nodes { name } }
      comments(first: 100) { ${PAGE} nodes { ${ENTRY} } }
      reviews(first: 100) { ${HAS_MORE} nodes { ${ENTRY} state commit { oid } comments { totalCount } } }
      reviewThreads(first: 100) { ${HAS_MORE} nodes { path line isResolved
        comments(first: 100) { ${HAS_MORE} nodes { ${ENTRY} } } } }
      commits(last: 100) { pageInfo { hasPreviousPage } nodes { commit { oid messageHeadline committedDate
        parents { totalCount }
        statusCheckRollup { state contexts(first: 100) { ${HAS_MORE} nodes { __typename
          ... on CheckRun { name conclusion detailsUrl }
          ... on StatusContext { context state targetUrl } } } } } } }
      closingIssuesReferences(first: 10) { ${HAS_MORE} nodes { number } }
    }
  }
}`;

const CLOSING_QUERY = `query AsfClosing($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { title closingIssuesReferences(first: 10) { nodes { number } } }
  }
}`;

const TICKET_HISTORY_QUERY = `query AsfTicketHistory($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { id title body url lastEditedAt author { login } authorAssociation
      labels(first: 100) { nodes { name } }
      comments(first: 100) { ${PAGE} nodes { ${ENTRY} } }
      timelineItems(first: 100, itemTypes: [LABELED_EVENT, UNLABELED_EVENT]) { ${HAS_MORE} nodes { __typename
        ... on LabeledEvent { ${LABEL_CHANGE} }
        ... on UnlabeledEvent { ${LABEL_CHANGE} } } } }
  }
}`;

const MORE_RETRO_COMMENTS = `query AsfMoreRetroComments($id: ID!, $after: String!) {
  node(id: $id) {
    ... on Issue { comments(first: 100, after: $after) { ${PAGE} nodes { ${ENTRY} } } }
    ... on PullRequest { comments(first: 100, after: $after) { ${PAGE} nodes { ${ENTRY} } } }
  }
}`;
