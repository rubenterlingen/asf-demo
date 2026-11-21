// The only module that talks to GitHub. Its methods are what ASF does, not HTTP verbs.
import { createSign } from "node:crypto";
import { isIntroComment, type Input, type Snapshot } from "./marker.ts";
import type { Kind, SubjectRef, TargetRepo } from "./subject.ts";
import { repoPath } from "./subject.ts";

export type SubjectView = {
  kind: Kind;
  /** False for a closed ticket and a closed or merged PR. */
  open: boolean;
  labels: string[];
  /** A PR's head branch. */
  headRef: string | undefined;
  /** A PR whose head branch is in a fork. */
  fromFork: boolean;
  /** The human input on the subject. */
  snapshot: Snapshot;
  /** The intro comment the App wrote earlier, if any. */
  intro: { id: number; body: string } | undefined;
  /** The bodies of the App's other comments, reviews and review comments: its replies. */
  replies: string[];
};

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Roles that may direct the factory: triage or higher. */
const DIRECTING_ROLES = new Set(["admin", "maintain", "write", "triage"]);

/** The "👍 Agree with all recommendations" box at the end of the App's questions, ticked or not. */
const AGREE_BOX = /^- \[[ x]\] 👍 Agree with all recommendations/im;

/** The App's own account, as it appears on comments and commits. */
export const appLogin = (slug: string): string => `${slug}[bot]`;

function api(apiUrl: string, credential: string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${credential}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw new GitHubError(
        `${method} ${path}: ${String(response.status)} ${await response.text()}`,
        response.status,
      );
    }
    return (response.status === 204 ? undefined : await response.json()) as T;
  }

  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const result = await call<{ data: T; errors?: { message: string }[] }>("POST", "/graphql", {
      query,
      variables,
    });
    if (result.errors?.length) throw new GitHubError(result.errors.map((e) => e.message).join("; "), 200);
    return result.data;
  }

  return { call, graphql };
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
 * names its installation; without it, the repo's installation is looked up.
 */
export async function connectAsApp(options: {
  apiUrl: string;
  clientId: string;
  privateKey: string;
  repo: TargetRepo;
  installationId?: number;
}): Promise<{ gh: GitHub; token: string; login: string }> {
  const app = api(options.apiUrl, appJwt(options.clientId, options.privateKey));
  const mint = async () => {
    const id =
      options.installationId ??
      (await app.call<{ id: number }>("GET", `/repos/${repoPath(options.repo)}/installation`)).id;
    return app.call<{ token: string }>("POST", `/app/installations/${String(id)}/access_tokens`, {
      repositories: [options.repo.name],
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

export function connect({ apiUrl, token }: { apiUrl: string; token: string }) {
  const { call, graphql } = api(apiUrl, token);
  const issuePath = (subject: SubjectRef) =>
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

  async function readComments(subject: SubjectNode): Promise<CommentNode[]> {
    return allPages(subject.comments, async (after) => {
      const data = await graphql<{ node: { comments: Page<CommentNode> } }>(MORE_COMMENTS, {
        id: subject.id,
        after,
      });
      return data.node.comments;
    });
  }

  async function readReviews(
    subject: SubjectNode,
  ): Promise<{ reviews: InputNode[]; reviewComments: InputNode[] }> {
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

    async readSubject(ref: SubjectRef): Promise<SubjectView> {
      const data = await graphql<{ repository: { issueOrPullRequest: SubjectNode | null } }>(SUBJECT_QUERY, {
        owner: ref.repo.owner,
        name: ref.repo.name,
        number: ref.number,
      });
      const subject = data.repository.issueOrPullRequest;
      if (!subject) throw new GitHubError(`${repoPath(ref.repo)}#${String(ref.number)} doesn't exist`, 404);

      const mayDirect = (login: string | undefined) => (login ? client.mayDirect(ref.repo, login) : false);
      const humanInput = async (nodes: (InputNode | CommentNode)[]): Promise<Input[]> => {
        const inputs: Input[] = [];
        for (const node of nodes) {
          // The App's question counts once a human ticked or unticked its Agree box: that human is the input.
          const editor = "editor" in node ? node.editor : undefined;
          const boxed = node.viewerDidAuthor && editor !== undefined && AGREE_BOX.test(node.body);
          const human = boxed ? editor?.login : node.author?.login;
          if ((node.viewerDidAuthor && !boxed) || !(await mayDirect(human))) continue;
          inputs.push({
            id: String(node.databaseId),
            nodeId: node.id,
            url: node.url,
            updatedAt: node.updatedAt,
            eyes: hasEyes(node),
          });
        }
        return inputs;
      };

      const comments = await readComments(subject);
      const { reviews, reviewComments } = await readReviews(subject);
      const intro = comments.findLast((c) => c.viewerDidAuthor && isIntroComment(c.body));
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
            eyes: hasEyes(subject),
          },
          comments: await humanInput(comments),
          reviews: await humanInput(reviews),
          reviewComments: await humanInput(reviewComments),
        },
        intro: intro && { id: intro.databaseId, body: intro.body },
        replies: [...comments, ...reviews, ...reviewComments]
          .filter((node) => node.viewerDidAuthor && node !== intro)
          .map((node) => node.body),
      };
    },

    async userId(login: string): Promise<number> {
      return (await call<{ id: number }>("GET", `/users/${encodeURIComponent(login)}`)).id;
    },

    async createComment(subject: SubjectRef, body: string): Promise<number> {
      return (await call<{ id: number }>("POST", `${issuePath(subject)}/comments`, { body })).id;
    },

    async readComment(repo: TargetRepo, id: number): Promise<string> {
      const path = `/repos/${repoPath(repo)}/issues/comments/${String(id)}`;
      return (await call<{ body: string }>("GET", path)).body;
    },

    async updateComment(repo: TargetRepo, id: number, body: string): Promise<void> {
      await call("PATCH", `/repos/${repoPath(repo)}/issues/comments/${String(id)}`, { body });
    },

    async labels(subject: SubjectRef): Promise<string[]> {
      const labels = await call<{ name: string }[]>("GET", `${issuePath(subject)}/labels`);
      return labels.map((label) => label.name);
    },

    async addLabel(subject: SubjectRef, label: string): Promise<void> {
      await call("POST", `${issuePath(subject)}/labels`, { labels: [label] });
    },

    /** Removes a label; a label that isn't there is fine. */
    async removeLabel(subject: SubjectRef, label: string): Promise<void> {
      try {
        await call("DELETE", `${issuePath(subject)}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
      }
    },

    /** Puts the App's 👀 on a comment, review or subject. */
    async addEyes(nodeId: string): Promise<void> {
      await graphql(EYES_MUTATION, { id: nodeId });
    },

    /** Takes the App's 👀 off a comment, review or subject. */
    async removeEyes(nodeId: string): Promise<void> {
      await graphql(REMOVE_EYES_MUTATION, { id: nodeId });
    },

    async dispatch(repo: string, eventType: string, payload: Record<string, unknown>): Promise<void> {
      await call("POST", `/repos/${repo}/dispatches`, { event_type: eventType, client_payload: payload });
    },

    /** Revokes the installation token this client uses. */
    async revokeToken(): Promise<void> {
      await call("DELETE", "/installation/token");
    },

    /** The workflow runs in `repo` that haven't completed, among its latest 100. */
    async activeRuns(repo: string): Promise<{ id: number; title: string }[]> {
      const { workflow_runs } = await call<{
        workflow_runs: { id: number; display_title: string; status: string }[];
      }>("GET", `/repos/${repo}/actions/runs?per_page=100`);
      return workflow_runs
        .filter((run) => run.status !== "completed")
        .map((run) => ({ id: run.id, title: run.display_title }));
    },

    /** Starts `.github/workflows/<file>` in `repo` on `ref`. */
    async startWorkflow(
      repo: string,
      file: string,
      ref: string,
      inputs: Record<string, string>,
    ): Promise<void> {
      await call("POST", `/repos/${repo}/actions/workflows/${file}/dispatches`, { ref, inputs });
    },

    async cancelRun(repo: string, id: number): Promise<void> {
      await call("POST", `/repos/${repo}/actions/runs/${String(id)}/cancel`);
    },
  };
  return client;
}

type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type Reactions = { reactionGroups: { content: string; viewerHasReacted: boolean }[] };
type InputNode = Reactions & {
  id: string;
  url: string;
  body: string;
  databaseId: number;
  updatedAt: string;
  viewerDidAuthor: boolean;
  author: { login: string } | null;
};
type CommentNode = InputNode & { editor: { login: string } | null };
type ReviewNode = InputNode & { comments: Page<InputNode> };
type SubjectNode = Reactions & {
  __typename: "Issue" | "PullRequest";
  id: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  labels: { nodes: { name: string }[] };
  headRefName?: string;
  isCrossRepository?: boolean;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  comments: Page<CommentNode>;
  reviews?: Page<ReviewNode>;
};

const hasEyes = (node: Reactions) =>
  node.reactionGroups.some((g) => g.content === "EYES" && g.viewerHasReacted);

const PAGE = "pageInfo { hasNextPage endCursor }";
const INPUT =
  "id databaseId url body updatedAt viewerDidAuthor author { login } reactionGroups { content viewerHasReacted }";
const COMMENTS = `${PAGE} nodes { ${INPUT} editor { login } }`;
const REVIEWS = `${PAGE} nodes { ${INPUT} comments(first: 100) { ${PAGE} nodes { ${INPUT} } } }`;
const SUBJECT =
  "id url state labels(first: 100) { nodes { name } } lastEditedAt editor { login } reactionGroups { content viewerHasReacted }";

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
  node(id: $id) { ... on PullRequestReview { comments(first: 100, after: $after) { ${PAGE} nodes { ${INPUT} } } } }
}`;

const EYES_MUTATION = `mutation AsfAddEyes($id: ID!) {
  addReaction(input: { subjectId: $id, content: EYES }) { clientMutationId }
}`;

const REMOVE_EYES_MUTATION = `mutation AsfRemoveEyes($id: ID!) {
  removeReaction(input: { subjectId: $id, content: EYES }) { clientMutationId }
}`;
