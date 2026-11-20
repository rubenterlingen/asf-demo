// A small GitHub client for the base: REST, GraphQL, and reading a ticket or PR's human input.
import type { Item, Snapshot } from "./marker.ts";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";

export type GitHub = ReturnType<typeof github>;

export function github(token: string) {
  async function rest<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }

  async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const result = await rest<{ data: T; errors?: { message: string }[] }>("POST", "/graphql", { query, variables });
    if (result.errors?.length) throw new Error(result.errors.map((e) => e.message).join("; "));
    return result.data;
  }

  return { rest, graphql };
}

type Node = {
  id: string;
  databaseId: number;
  updatedAt: string;
  viewerDidAuthor: boolean;
  author: { login: string } | null;
  reactionGroups: { content: string; viewerHasReacted: boolean }[];
};
type CommentNode = Node & { body: string };
type Subject = {
  __typename: "Issue" | "PullRequest";
  id: string;
  lastEditedAt: string | null;
  editor: { login: string } | null;
  reactionGroups: Node["reactionGroups"];
  comments: { nodes: CommentNode[] };
  reviews?: { nodes: (Node & { comments: { nodes: Node[] } })[] };
};

const FIELDS = "id databaseId updatedAt viewerDidAuthor author { login } reactionGroups { content viewerHasReacted }";

// The first 100 of each: enough for the demo's tickets and PRs.
const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { id lastEditedAt editor { login } reactionGroups { content viewerHasReacted }
        comments(first: 100) { nodes { ${FIELDS} body } } }
      ... on PullRequest { id lastEditedAt editor { login } reactionGroups { content viewerHasReacted }
        comments(first: 100) { nodes { ${FIELDS} body } }
        reviews(first: 100) { nodes { ${FIELDS} comments(first: 100) { nodes { ${FIELDS} } } } } }
    }
  }
}`;

const eyes = (node: { reactionGroups: Node["reactionGroups"] }) =>
  node.reactionGroups.some((group) => group.content === "EYES" && group.viewerHasReacted);

/** Reads a ticket or PR: its human input, and the status comment the App wrote, if any. */
export async function readSubject(gh: GitHub, repo: string, number: number) {
  const [owner, name] = repo.split("/");
  const data = await gh.graphql<{ repository: { issueOrPullRequest: Subject } }>(QUERY, { owner, name, number });
  const subject = data.repository.issueOrPullRequest;

  // Human input: by someone with triage rights or higher, never by the App itself.
  const roles = new Map<string, boolean>();
  async function isHuman(login: string | undefined): Promise<boolean> {
    if (!login) return false;
    if (!roles.has(login)) {
      const role = await gh
        .rest<{ role_name: string }>("GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)
        .then((r) => r.role_name, () => "none");
      roles.set(login, ["admin", "maintain", "write", "triage"].includes(role));
    }
    return roles.get(login)!;
  }
  async function human(nodes: Node[]): Promise<Item[]> {
    const items: Item[] = [];
    for (const node of nodes) {
      if (node.viewerDidAuthor || !(await isHuman(node.author?.login))) continue;
      items.push({ id: String(node.databaseId), nodeId: node.id, updatedAt: node.updatedAt, eyes: eyes(node) });
    }
    return items;
  }

  const reviews = subject.reviews?.nodes ?? [];
  const status = subject.comments.nodes.find((c) => c.viewerDidAuthor && c.body.includes("<!-- asf-status"));
  const snapshot: Snapshot = {
    subject: {
      nodeId: subject.id,
      editedAt: subject.lastEditedAt,
      humanEdit: await isHuman(subject.editor?.login),
      eyes: eyes(subject),
    },
    comments: await human(subject.comments.nodes),
    reviews: await human(reviews),
    reviewComments: await human(reviews.flatMap((review) => review.comments.nodes)),
  };
  return {
    kind: subject.__typename === "PullRequest" ? ("pr" as const) : ("issue" as const),
    snapshot,
    status: status && { id: status.databaseId, body: status.body },
  };
}

/** The visible first line of a status comment. */
export function statusLine(task: string, state: string): string {
  const url = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  return `**ASF** · \`${task}\` · ${state} · [run](${url})`;
}
