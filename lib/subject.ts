// The target repo and the subject (ticket or PR) a run works on.

export type TargetRepo = { owner: string; name: string };

export type SubjectRef = { repo: TargetRepo; number: number };

export type Kind = "ticket" | "pr";

/** Reads `owner/name`. */
export function parseRepo(text: string): TargetRepo {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(text);
  if (!match?.[1] || !match[2]) throw new Error(`A target repo is owner/name, not '${text}'.`);
  return { owner: match[1], name: match[2] };
}

export const repoPath = (repo: TargetRepo): string => `${repo.owner}/${repo.name}`;

export const describeSubject = (subject: SubjectRef): string =>
  `${repoPath(subject.repo)}#${String(subject.number)}`;
