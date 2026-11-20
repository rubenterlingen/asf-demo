// The only module that talks to GitHub. Its methods are what ASF does, not HTTP verbs.
import type { Item, Snapshot } from "./marker.ts";

export type Kind = "issue" | "pr";

export type SubjectView = {
  kind: Kind;
  /** A PR's head branch. */
  headRef?: string;
  /** The human input on the subject. */
  snapshot: Snapshot;
  /** The status comment the App wrote earlier, if any. */
  status?: { id: number; body: string };
};

export type GitHub = ReturnType<typeof connect>;

/** Roles that may direct the factory: triage or higher. */
const DIRECTING_ROLES = new Set(["admin", "maintain", "write", "triage"]);

export function connect({ apiUrl, token }: { apiUrl: string; token: string }) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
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

  return {
    async readSubject(repo: string, number: number): Promise<SubjectView> {
      const [owner, name] = repo.split("/");
      const data = await graphql<{ repository: { issueOrPullRequest: SubjectNode | null } }>(SUBJECT_QUERY, {
        owner,
        name,
        number,
      });
      const subject = data.repository.issueOrPullRequest;
      if (!subject) throw new GitHubError(`${repo}#${String(number)} doesn't exist`, 404);

      const roles = new Map<string, boolean>();
      const directs = async (login: string | undefined): Promise<boolean> => {
        if (!login) return false;
        let allowed = roles.get(login);
        if (allowed === undefined) {
          const role = await call<{ role_name: string }>(
            "GET",
            `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
          ).then(
            (r) => r.role_name,
            (error: unknown) => {
              if (error instanceof GitHubError && error.status === 404) return "none";
              throw error;
            },
          );
          allowed = DIRECTING_ROLES.has(role);
          roles.set(login, allowed);
        }
        return allowed;
      };
      const human = async (nodes: InputNode[]): Promise<Item[]> => {
        const items: Item[] = [];
        for (const node of nodes) {
          if (node.viewerDidAuthor || !(await directs(node.author?.login))) continue;
          items.push({
            id: String(node.databaseId),
            nodeId: node.id,
            updatedAt: node.updatedAt,
            eyes: hasEyes(node),
          });
        }
        return items;
      };

      const reviews = subject.reviews?.nodes ?? [];
      const status = subject.comments.nodes.find(
        (c) => c.viewerDidAuthor && c.body.includes("<!-- asf-status"),
      );
      return {
        kind: subject.__typename === "PullRequest" ? "pr" : "issue",
        headRef: subject.headRefName,
        snapshot: {
          subject: {
            nodeId: subject.id,
            editedAt: subject.lastEditedAt,
            humanEdit: await directs(subject.editor?.login),
            eyes: hasEyes(subject),
          },
          comments: await human(subject.comments.nodes),
          reviews: await human(reviews),
          reviewComments: await human(reviews.flatMap((review) => review.comments.nodes)),
        },
        status: status && { id: status.databaseId, body: status.body },
      };
    },

    async botUserId(slug: string): Promise<number> {
      return (await call<{ id: number }>("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`)).id;
    },

    async createComment(repo: string, number: number, body: string): Promise<number> {
      return (
        await call<{ id: number }>("POST", `/repos/${repo}/issues/${String(number)}/comments`, { body })
      ).id;
    },

    async readComment(repo: string, id: number): Promise<string> {
      return (await call<{ body: string }>("GET", `/repos/${repo}/issues/comments/${String(id)}`)).body;
    },

    async updateComment(repo: string, id: number, body: string): Promise<void> {
      await call("PATCH", `/repos/${repo}/issues/comments/${String(id)}`, { body });
    },

    async labels(repo: string, number: number): Promise<string[]> {
      const labels = await call<{ name: string }[]>("GET", `/repos/${repo}/issues/${String(number)}/labels`);
      return labels.map((label) => label.name);
    },

    async addLabel(repo: string, number: number, label: string): Promise<void> {
      await call("POST", `/repos/${repo}/issues/${String(number)}/labels`, { labels: [label] });
    },

    /** Removes a label; a label that isn't there is fine. */
    async removeLabel(repo: string, number: number, label: string): Promise<void> {
      try {
        await call("DELETE", `/repos/${repo}/issues/${String(number)}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
      }
    },

    /** Replaces the App's 👀 on a comment, review or subject with 🚀. */
    async swapEyesForRocket(nodeId: string): Promise<void> {
      await graphql(SWAP_MUTATION, { id: nodeId });
    },

    async dispatch(repo: string, eventType: string, payload: Record<string, unknown>): Promise<void> {
      await call("POST", `/repos/${repo}/dispatches`, { event_type: eventType, client_payload: payload });
    },
  };
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type Reactions = { reactionGroups: { content: string; viewerHasReacted: boolean }[] };
type InputNode = Reactions & {
  id: string;
  databaseId: number;
  updatedAt: string;
  viewerDidAuthor: boolean;
  author: { login: string } | null;
};
type SubjectNode = Reactions & {
  __typename: "Issue" | "PullRequest";
  id: string;
  headRefName?: string;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  comments: { nodes: (InputNode & { body: string })[] };
  reviews?: { nodes: (InputNode & { comments: { nodes: InputNode[] } })[] };
};

const hasEyes = (node: Reactions) =>
  node.reactionGroups.some((g) => g.content === "EYES" && g.viewerHasReacted);

const INPUT =
  "id databaseId updatedAt viewerDidAuthor author { login } reactionGroups { content viewerHasReacted }";
const SUBJECT = "id lastEditedAt editor { login } reactionGroups { content viewerHasReacted }";

// The first 100 of each: enough for the demo's tickets and PRs.
const SUBJECT_QUERY = `query AsfSubject($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { ${SUBJECT} comments(first: 100) { nodes { ${INPUT} body } } }
      ... on PullRequest { ${SUBJECT} headRefName
        comments(first: 100) { nodes { ${INPUT} body } }
        reviews(first: 100) { nodes { ${INPUT} comments(first: 100) { nodes { ${INPUT} } } } } }
    }
  }
}`;

const SWAP_MUTATION = `mutation AsfSwapReaction($id: ID!) {
  removeReaction(input: { subjectId: $id, content: EYES }) { clientMutationId }
  addReaction(input: { subjectId: $id, content: ROCKET }) { clientMutationId }
}`;
