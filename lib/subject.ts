// The target repo and the subject (ticket or PR) a run works on.

export type TargetRepo = { owner: string; name: string };

/**
 * A ticket or PR by its key, which names its ticket tracker too: a GitHub number, as `42`, is an
 * issue or PR of GitHub's; a Jira key, as `POR-1`, a ticket of the Jira project its prefix names
 * (lib/trackers.ts). A PR is always GitHub's.
 */
export type SubjectRef = { repo: TargetRepo; key: string };

export type Kind = "ticket" | "pr";

/** A GitHub issue or PR number, as a key. */
export const GITHUB_KEY = /^[1-9]\d*$/;

/** A Jira issue key: the project's key, a hyphen, the issue's number. */
export const JIRA_KEY = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/;

/** Whether `key` is a subject's key, in either form. */
export const isKey = (key: string): boolean => GITHUB_KEY.test(key) || JIRA_KEY.test(key);

/** Reads a subject's key, as a workflow input or an event passes it; throws on anything else. */
export function parseKey(text: string): string {
  if (!isKey(text))
    throw new Error(`A ticket or PR is a number, as 42, or a Jira key, as POR-1, not '${text}'.`);
  return text;
}

/** Reads `owner/name`. */
export function parseRepo(text: string): TargetRepo {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(text);
  if (!match?.[1] || !match[2]) throw new Error(`A target repo is owner/name, not '${text}'.`);
  return { owner: match[1], name: match[2] };
}

export const repoPath = (repo: TargetRepo): string => `${repo.owner}/${repo.name}`;

/** How people name a subject: `#42` on GitHub, its key, as `POR-1`, on Jira. */
export const subjectName = (key: string): string => (GITHUB_KEY.test(key) ? `#${key}` : key);

/** The subject as run-names and logs name it: `owner/name#42`, `owner/name#POR-1`. */
export const describeSubject = (subject: SubjectRef): string => `${repoPath(subject.repo)}#${subject.key}`;

/** The queue a ticket's runs wait in, and its factory PRs' (lib/tasks.ts queueOf): `agent/<key>`. */
export const ticketQueue = (key: string): string => `agent/${key}`;

/** The ticket's key an `agent/<key>` branch is for; none for any other branch, a `-wip` one too. */
export const ticketOfBranch = (branch: string | undefined): string | undefined => {
  const key = /^agent\/(.+)$/.exec(branch ?? "")?.[1];
  return key !== undefined && isKey(key) ? key : undefined;
};

/** A branch where a stopped task's work goes (lib/workspace.ts wipBranch): never a PR's own. */
export const isWipBranch = (branch: string | undefined): boolean => /^agent\/.+-wip$/.test(branch ?? "");
