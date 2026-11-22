// The retro on a closed PR: what it looks back on, whose words it sees, and what went wrong, which
// the router checks before it starts one. lib/retro-inputs.ts collects the inputs for its agent.
import type { GitHub } from "./github.ts";
import { NEEDS_HUMAN, RETRO } from "./labels.ts";
import { readTag, type Tag } from "./reply.ts";
import type { SubjectRef } from "./subject.ts";

/**
 * A comment, review or review comment; `byApp` when the App wrote it. `association` is GitHub's
 * author association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE…
 */
export type Entry = {
  author: string;
  association: string;
  byApp: boolean;
  body: string;
  createdAt: string;
  url: string;
};

/** A review: its state (APPROVED, CHANGES_REQUESTED, COMMENTED…), the commit it reviewed, its inline comments. */
export type PrReview = Entry & { state: string; commit: string | null; comments: number };

export type ReviewThread = { path: string; line: number | null; resolved: boolean; comments: Entry[] };

/**
 * A commit of the PR, with its CI: the rolled-up state (null without CI) and each check. `merge`
 * when it has two parents, as an "Update branch" that brings in the base branch.
 */
export type PrCommit = {
  oid: string;
  message: string;
  committedAt: string;
  merge: boolean;
  ci: string | null;
  checks: { name: string; result: string; url: string | null }[];
};

export type LabelChange = { action: "added" | "removed"; label: string; actor: string; createdAt: string };

/** What a sift left out: the number of comments, reviews and review comments by others. */
export type LeftOut = { comments: number; reviews: number; reviewComments: number };

/** A ticket the PR closes, by GitHub's closing references. */
export type ClosedTicket = {
  number: number;
  title: string;
  body: string;
  url: string;
  lastEditedAt: string | null;
  labels: string[];
  comments: Entry[];
  labelHistory: LabelChange[];
  left: LeftOut;
};

/**
 * Everything a retro looks back on: the PR, and the tickets it closes. `cut` names the lists that
 * had more than one read returns, as "comments of ticket #7".
 */
export type RetroSources = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  author: string;
  headRef: string;
  labels: string[];
  comments: Entry[];
  reviews: PrReview[];
  threads: ReviewThread[];
  commits: PrCommit[];
  tickets: ClosedTicket[];
  left: LeftOut;
  cut: string[];
};

/** The branch a retro PR comes from, with the closed PR's number after it. */
export const RETRO_BRANCH = "agent/retro-";

/** Author associations whose words a retro sees, beside those who direct the factory. */
const SEEN = new Set(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);

const none = (): LeftOut => ({ comments: 0, reviews: 0, reviewComments: 0 });

/**
 * The sources with only the words a retro sees: the factory's own, and those of people associated
 * with the repo or who direct the factory there. Everyone else's are only counted, in `left`.
 */
async function sift(
  sources: RetroSources,
  mayDirect: (login: string) => Promise<boolean>,
): Promise<RetroSources> {
  const seen = async (entry: Entry) => entry.byApp || SEEN.has(entry.association) || mayDirect(entry.author);
  const keep = async <T extends Entry>(entries: T[], left: LeftOut, kind: keyof LeftOut): Promise<T[]> => {
    const kept: T[] = [];
    for (const entry of entries) {
      if (await seen(entry)) kept.push(entry);
      else left[kind]++;
    }
    return kept;
  };
  const left = none();
  const threads: ReviewThread[] = [];
  for (const thread of sources.threads) {
    const comments = await keep(thread.comments, left, "reviewComments");
    if (comments.length) threads.push({ ...thread, comments });
  }
  const tickets: ClosedTicket[] = [];
  for (const ticket of sources.tickets) {
    const ticketLeft = none();
    tickets.push({
      ...ticket,
      comments: await keep(ticket.comments, ticketLeft, "comments"),
      left: ticketLeft,
    });
  }
  return {
    ...sources,
    comments: await keep(sources.comments, left, "comments"),
    reviews: await keep(sources.reviews, left, "reviews"),
    threads,
    tickets,
    left,
  };
}

/** A closed PR and the tickets it closes, with only the words a retro sees. */
export async function readRetro(gh: GitHub, subject: SubjectRef): Promise<RetroSources> {
  return sift(await gh.readRetroSources(subject), (login) => gh.mayDirect(subject.repo, login));
}

/** The tags of the App's replies on the PR and its tickets: the factory's runs there. */
export function factoryRuns(sources: RetroSources): (Tag & { on: number })[] {
  const tags = (on: number, entries: Entry[]) =>
    entries.flatMap((entry) => {
      const ending = entry.byApp ? readTag(entry.body) : undefined;
      return ending?.kind === "reply" ? [{ ...ending.tag, on }] : [];
    });
  const all = [
    ...tags(sources.number, [...sources.comments, ...sources.reviews]),
    ...sources.tickets.flatMap((ticket) => tags(ticket.number, ticket.comments)),
  ];
  return [...new Map(all.map((tag) => [tag.run, tag])).values()];
}

/** A finding in the App's review summary, as the review task numbers them. */
const FINDING = /\*\*\d+ · (?:Standards|Spec)\*\*/;

/** A review that asks for something: changes requested, inline comments, or a finding in the App's summary. */
function hasFindings(review: PrReview): boolean {
  if (review.state === "CHANGES_REQUESTED" || review.comments > 0) return true;
  return review.byApp && FINDING.test(review.body);
}

/**
 * Whether a commit other than a merge came after the commit `review` reviewed. A reviewed commit
 * that is no longer on the PR was pushed over.
 */
function pushedAfter(review: PrReview, commits: PrCommit[]): boolean {
  if (review.commit === null) return false;
  const at = commits.findIndex((commit) => commit.oid === review.commit);
  return at < 0 || commits.slice(at + 1).some((commit) => !commit.merge);
}

/** What went wrong on the PR, as the signals that a retro is worth its run; empty when nothing did. */
export function retroSignals(sources: RetroSources): string[] {
  const runs = factoryRuns(sources);
  const count = (task: string, on?: number) =>
    runs.filter((run) => run.task === task && (on === undefined || run.on === on)).length;
  const signals: [boolean, string][] = [
    [sources.labels.includes(RETRO), RETRO],
    [sources.reviews.some(hasFindings), "a review with findings"],
    [sources.commits.some((c) => c.ci === "FAILURE" || c.ci === "ERROR"), "a failed CI run"],
    [sources.reviews.some((r) => pushedAfter(r, sources.commits)), "a push after a review"],
    [sources.state === "CLOSED", "closed without merging"],
    [runs.some((run) => run.mark === "failed"), "a failed run"],
    [runs.some((run) => run.tries > 1), "a retry"],
    [count("implement") > 1, "more than one implement run"],
    [
      sources.tickets.some((t) =>
        t.labelHistory.some((c) => c.action === "added" && c.label === NEEDS_HUMAN),
      ),
      `${NEEDS_HUMAN} on its ticket`,
    ],
    [sources.tickets.some((t) => count("plan", t.number) > 2), "more than two plan runs"],
  ];
  return signals.filter(([fired]) => fired).map(([, name]) => name);
}

/** The retro's gate: what went wrong on the closed PR. A PR without a signal costs no agent run. */
export const retroGate = async (gh: GitHub, subject: SubjectRef): Promise<string[]> =>
  retroSignals(await readRetro(gh, subject));
