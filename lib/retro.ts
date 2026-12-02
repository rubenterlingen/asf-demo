// The retro on a closed PR: what it looks back on, whose words it sees, and what went wrong, which
// the router checks before it starts one. lib/retro-inputs.ts collects the inputs for its agent.
import { issueRef, type GitHub } from "./github.ts";
import { NEEDS_HUMAN, RETRO, THROWAWAY } from "./labels.ts";
import { readTag, type Tag } from "./reply.ts";
import { describeSubject, subjectName, type SubjectRef } from "./subject.ts";
import { ticketsOfPr, type Trackers } from "./trackers.ts";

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

/** A ticket the PR names, by its tracker's convention; `author` and `association` are its body's. */
export type ClosedTicket = {
  /** Its key in its ticket tracker. */
  key: string;
  title: string;
  body: string;
  author: string;
  association: string;
  url: string;
  lastEditedAt: string | null;
  labels: string[];
  comments: Entry[];
  labelHistory: LabelChange[];
};

/** The PR as the git host gives it to a retro, with the keys of the tickets it closes. */
export type PrSources = Omit<RetroSources, "tickets"> & { closes: string[] };

/**
 * Everything a retro looks back on: the PR, and the tickets it closes. `truncated` names the lists
 * that had more than one read returns, as "reviews". `author` and `association` are the PR's body's.
 */
export type RetroSources = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  author: string;
  association: string;
  /** Whether the App opened the PR, as it does from a ticket's run: a retro sees its words. */
  byApp: boolean;
  headRef: string;
  labels: string[];
  comments: Entry[];
  reviews: PrReview[];
  threads: ReviewThread[];
  commits: PrCommit[];
  tickets: ClosedTicket[];
  truncated: string[];
};

/** What a sift left out: the number of comments, reviews and review comments by others. */
export type LeftOut = { comments: number; reviews: number; reviewComments: number };

/** What the sift left out of a PR or ticket: others' words by count, and its title and body when they're another's. */
export type Sift = { left: LeftOut; textLeftOut: boolean };

export type SiftedTicket = ClosedTicket & Sift;

/** The sources as a retro sees them (`readRetro`). */
export type SiftedSources = Omit<RetroSources, "tickets"> & Sift & { tickets: SiftedTicket[] };

/** The branch a retro PR comes from, with the closed PR's number after it. */
export const RETRO_BRANCH = "agent/retro-";

/** Author associations whose words a retro sees, beside those who direct the factory. */
const SEEN = new Set(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);

const noneLeftOut = (): LeftOut => ({ comments: 0, reviews: 0, reviewComments: 0 });

/** A working comment of the App's: a run saying it's at work, no input of its own. */
const isWorking = (entry: Entry): boolean => entry.byApp && readTag(entry.body).kind === "working";

/**
 * The sources with only the words a retro sees: the factory's own, and those of people associated
 * with the repo or who direct the factory there. Everyone else's comments are only counted, in
 * `left`, and a title and body of theirs is left out, with `textLeftOut`. Working comments go.
 */
async function sift(
  sources: RetroSources,
  mayDirect: (login: string) => Promise<boolean>,
): Promise<SiftedSources> {
  const seen = async (author: { author: string; association: string; byApp?: boolean }) =>
    author.byApp === true || SEEN.has(author.association) || mayDirect(author.author);
  const keep = async <T extends Entry>(entries: T[], left: LeftOut, kind: keyof LeftOut): Promise<T[]> => {
    const kept: T[] = [];
    for (const entry of entries.filter((e) => !isWorking(e))) {
      if (await seen(entry)) kept.push(entry);
      else left[kind]++;
    }
    return kept;
  };
  /** The title and body, or nothing of them when they're another's. */
  const text = async (item: {
    author: string;
    association: string;
    byApp?: boolean;
    title: string;
    body: string;
  }) =>
    (await seen(item))
      ? { title: item.title, body: item.body, textLeftOut: false }
      : { title: "", body: "", textLeftOut: true };
  const left = noneLeftOut();
  const threads: ReviewThread[] = [];
  for (const thread of sources.threads) {
    const comments = await keep(thread.comments, left, "reviewComments");
    if (comments.length) threads.push({ ...thread, comments });
  }
  const tickets: SiftedTicket[] = [];
  for (const ticket of sources.tickets) {
    const ticketLeft = noneLeftOut();
    tickets.push({
      ...ticket,
      ...(await text(ticket)),
      comments: await keep(ticket.comments, ticketLeft, "comments"),
      left: ticketLeft,
    });
  }
  return {
    ...sources,
    ...(await text(sources)),
    comments: await keep(sources.comments, left, "comments"),
    reviews: await keep(sources.reviews, left, "reviews"),
    threads,
    tickets,
    left,
  };
}

/**
 * A closed PR, from the git host, and every ticket it names (lib/trackers.ts ticketsOfPr), each
 * from its ticket tracker, with only the words a retro sees.
 */
export async function readRetro(gh: GitHub, trackers: Trackers, subject: SubjectRef): Promise<SiftedSources> {
  const { closes, ...pr } = await gh.readRetroSources(issueRef(subject));
  const tickets: ClosedTicket[] = [];
  const truncated = [...pr.truncated];
  for (const ticketRef of ticketsOfPr(subject.repo, { title: pr.title, closes })) {
    const { key } = ticketRef;
    const { labelHistoryCut, ...ticket } = await trackers.of(ticketRef).readHistory(ticketRef);
    if (labelHistoryCut) truncated.push(`label history of ticket ${subjectName(key)}`);
    tickets.push({ key, ...ticket });
  }
  return sift({ ...pr, tickets, truncated }, (login) => gh.mayDirect(subject.repo, login));
}

/** The tags of the App's own entries: the factory's runs in them. Others' copies of a tag don't count. */
export function appRuns(on: string, entries: { byApp?: boolean; body: string }[]): (Tag & { on: string })[] {
  return entries.flatMap((entry) => {
    const ending = entry.byApp ? readTag(entry.body) : undefined;
    return ending?.kind === "reply" ? [{ ...ending.tag, on }] : [];
  });
}

/** The tags of the App's replies on the PR, its review threads and its tickets: the factory's runs there. */
export function factoryRuns(sources: SiftedSources): (Tag & { on: string })[] {
  const all = [
    ...appRuns(String(sources.number), [
      ...sources.comments,
      ...sources.reviews,
      ...sources.threads.flatMap((thread) => thread.comments),
    ]),
    ...sources.tickets.flatMap((ticket) => appRuns(ticket.key, ticket.comments)),
  ];
  return [...new Map(all.map((tag) => [tag.run, tag])).values()];
}

/** A finding in the App's review summary, as the review task numbers them. */
const FINDING = /\*\*\d+ · (?:Standards|Spec)\*\*/;

/**
 * A review that asks for something: a person's that requests changes or has inline comments, or
 * one of the review task's with an inline finding or one in its summary. The App's other reviews
 * only hold its replies in review threads.
 */
function hasFindings(review: PrReview): boolean {
  if (!review.byApp) return review.state === "CHANGES_REQUESTED" || review.comments > 0;
  const ending = readTag(review.body);
  return (
    ending.kind === "reply" &&
    ending.tag.task === "review" &&
    (review.comments > 0 || FINDING.test(review.body))
  );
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

/**
 * Whether the ticket got `needs-human` for a stuck factory, not for a question: it also holds a
 * failure's reply, or a limit's pause note, which the App leaves where it adds the label then.
 */
function stuck(ticket: ClosedTicket): boolean {
  const added = ticket.labelHistory.some((c) => c.action === "added" && c.label === NEEDS_HUMAN);
  return (
    added &&
    ticket.comments.some((entry) => {
      if (!entry.byApp) return false;
      const ending = readTag(entry.body);
      return ending.kind === "pause" || (ending.kind === "reply" && ending.tag.mark === "failed");
    })
  );
}

/** What went wrong on the PR, as the signals that a retro is worth its run; empty when nothing did. */
export function retroSignals(sources: SiftedSources): string[] {
  const runs = factoryRuns(sources);
  const count = (task: string, on?: string) =>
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
    [sources.tickets.some(stuck), `${NEEDS_HUMAN} on its ticket`],
    [sources.tickets.some((t) => count("plan", t.key) > 2), "more than two plan runs"],
  ];
  return signals.filter(([fired]) => fired).map(([, name]) => name);
}

/** What an after-close task's gate found: what went wrong on the PR, or why it gets no run at all. */
export type Gate = { signals: string[] } | { ignored: string };

/**
 * The retro's gate: what went wrong on the closed PR. A PR without a signal costs no agent run, and
 * neither does a throwaway one, or one that closes a throwaway ticket, whatever went wrong.
 */
export async function retroGate(gh: GitHub, trackers: Trackers, subject: SubjectRef): Promise<Gate> {
  const sources = await readRetro(gh, trackers, subject);
  const where = describeSubject(subject);
  if (sources.labels.includes(THROWAWAY)) return { ignored: `${where} is a throwaway.` };
  const ticket = sources.tickets.find((t) => t.labels.includes(THROWAWAY));
  if (ticket) return { ignored: `${subjectName(ticket.key)}, which ${where} closes, is a throwaway.` };
  return { signals: retroSignals(sources) };
}
