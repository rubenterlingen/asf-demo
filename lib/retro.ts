// The retro on a closed PR: what it looks back on, what the router checks before it starts one,
// and the branch its retro PR comes from. lib/retro-inputs.ts collects the inputs for its agent.
import type { GitHub, SubjectView } from "./github.ts";
import { NEEDS_HUMAN, RETRO } from "./labels.ts";
import { readTag, type Tag } from "./reply.ts";
import type { TaskRun } from "./runs.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";

/** A comment, review or review comment; `byApp` when the App wrote it. */
export type Entry = { author: string; byApp: boolean; body: string; createdAt: string; url: string };

/** A review: its state (APPROVED, CHANGES_REQUESTED, COMMENTED…), the commit it reviewed, its inline comments. */
export type PrReview = Entry & { state: string; commit: string | null; comments: number };

export type ReviewThread = { path: string; line: number | null; resolved: boolean; comments: Entry[] };

/** A commit of the PR, with its CI: the rolled-up state (null without CI) and each check. */
export type PrCommit = {
  oid: string;
  message: string;
  committedAt: string;
  ci: string | null;
  checks: { name: string; result: string; url: string | null }[];
};

export type LabelChange = { action: "added" | "removed"; label: string; actor: string; createdAt: string };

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
};

/** Everything a retro looks back on: the PR, and the tickets it closes. */
export type RetroSources = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  author: string;
  headRef: string;
  headOid: string;
  labels: string[];
  comments: Entry[];
  reviews: PrReview[];
  threads: ReviewThread[];
  commits: PrCommit[];
  tickets: ClosedTicket[];
};

/** The branch of a PR's retro PR, which never gets a retro of its own. */
export const retroBranch = (number: number): string => `agent/retro-${String(number)}`;
export const isRetroBranch = (branch: string | undefined): boolean => /^agent\/retro-\d+$/.test(branch ?? "");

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

/** A review that asks for something: changes requested, inline comments, or a review comment's text. */
function hasFindings(review: PrReview): boolean {
  if (review.state === "CHANGES_REQUESTED" || review.comments > 0) return true;
  if (review.byApp) return FINDING.test(review.body);
  return review.state === "COMMENTED" && review.body.trim() !== "";
}

/** What went wrong on the PR, as the signals that a retro is worth its run; empty when nothing did. */
export function retroSignals(sources: RetroSources): string[] {
  const runs = factoryRuns(sources);
  const count = (task: string, on?: number) =>
    runs.filter((run) => run.task === task && (on === undefined || run.on === on)).length;
  const opened = Date.parse(sources.createdAt);
  const signals: [boolean, string][] = [
    [sources.labels.includes(RETRO), RETRO],
    [sources.reviews.some(hasFindings), "a review with findings"],
    [sources.commits.some((c) => c.ci === "FAILURE" || c.ci === "ERROR"), "a failed CI run"],
    [sources.reviews.some((r) => r.commit !== null && r.commit !== sources.headOid), "a push after a review"],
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
    [
      sources.tickets.some((t) => t.lastEditedAt !== null && Date.parse(t.lastEditedAt) > opened),
      "the plan edited after the PR opened",
    ],
  ];
  return signals.filter(([fired]) => fired).map(([, name]) => name);
}

/** Whether the PR has had its retro: a retro's reply that isn't a failed run's. */
const hadRetro = (view: SubjectView): boolean =>
  view.replies.some((reply) => {
    const ending = readTag(reply.body);
    return ending.kind === "reply" && ending.tag.task === "retro" && ending.tag.mark !== "failed";
  });

/**
 * Why the router holds a retro back on a closed PR, or the signals it starts on. A PR gets one
 * retro, and only when something went wrong on it: a PR without a signal costs no agent run.
 */
export async function checkRetro(
  subject: SubjectRef,
  view: SubjectView,
  gh: GitHub,
  active: TaskRun[],
): Promise<{ held: string } | { signals: string[] }> {
  const where = describeSubject(subject);
  if (hadRetro(view)) return { held: `Ignored: ${where} has had its retro.` };
  if (active.some((run) => run.task === "retro")) return { held: `Ignored: a retro is at work on ${where}.` };
  const signals = retroSignals(await gh.readRetroSources(subject));
  if (!signals.length) return { held: `Ignored: nothing went wrong on ${where}, so it gets no retro.` };
  return { signals };
}
