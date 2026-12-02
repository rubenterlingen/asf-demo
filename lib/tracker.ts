// The ticket tracker, as the runner talks to it: Begin reads the run's ticket, the run's factory tool
// server (lib/tools/) writes the agent's replies, labels and plan, and End its working comment's
// end. The agent never talks to it itself (docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md). Its implementations are GitHub
// Issues (lib/github.ts, githubIssues) and Jira (lib/jira.ts); lib/trackers.ts picks a subject's.
import type { ConversationEntry } from "./conversation.ts";
import type { Snapshot } from "./input.ts";
import type { Reply } from "./reply.ts";
import type { Entry, LabelChange } from "./retro.ts";
import type { Kind, SubjectRef, TargetRepo } from "./subject.ts";

/** A ticket or PR as one read returned it. */
export type SubjectView = {
  kind: Kind;
  /** False for a closed ticket and a closed or merged PR. */
  open: boolean;
  labels: string[];
  /** A PR's head branch. */
  headRef: string | undefined;
  /** Who opened a PR, as the App's own login writes it: a bot's ends in `[bot]`. */
  author?: string;
  /** A PR's head commit; none where the tracker doesn't say. */
  headOid?: string;
  /** A PR whose head branch is in a fork. */
  fromFork: boolean;
  /** The human input on the subject. */
  snapshot: Snapshot;
  /** The App's comments, reviews and review comments: its replies. */
  replies: Reply[];
  /** The body, comments, reviews and review comments, as they stood when the read was answered. */
  conversation: ConversationEntry[];
  /** When the read was answered, by the tracker's own clock: what changed before then is in this view. */
  readAt: string;
};

/**
 * A ticket by its tracker's own key, which is opaque: `42` in GitHub Issues, `PAY-123` in Jira.
 * GitHub Issues numbers a PR as one of its issues, so there a PR's number is a key too.
 */
export type TicketRef = SubjectRef;

/**
 * A ticket as a retro looks back on it: every comment, with how its author relates to the repo
 * (`association`, as the body's author's), and its label changes, oldest first;
 * `labelHistoryCut` when there were more than one read returns.
 */
export type TicketHistory = {
  title: string;
  body: string;
  author: string;
  association: string;
  url: string;
  lastEditedAt: string | null;
  labels: string[];
  comments: Entry[];
  labelHistory: LabelChange[];
  labelHistoryCut: boolean;
};

/**
 * What a tracker keeps between two of a run's polls of a subject, as its conditional requests need
 * it: GitHub's ETag per read. Opaque to the runner.
 */
export type PollTags = Record<string, string>;

/** A poll's ask: the subject's kind, what changed at or after `since` counts, and the last poll's tags. */
export type PollAsk = { kind: Kind; since: string; tags: PollTags };

/** A person's entry the run saw while it worked: its kind as a Change names it, and its ID; none for the body. */
export type SeenEntry = { kind: "body" | "comment" | "review" | "review comment"; id?: string };

/** An open ticket, as a list of them shows it. */
export type OpenTicket = { ticket: TicketRef; title: string; body: string; url: string };

/** A ticket a search found: open or closed, with its labels. */
export type FoundTicket = OpenTicket & { open: boolean; labels: string[] };

/** What a search for tickets asks: each part it names narrows it. */
export type TicketQuery = { label?: string; text?: string; open?: boolean };

/**
 * What the runner does on a ticket. A comment's body ends with its hidden tag (lib/reply.ts), as
 * a reply's and a working comment's do; comment IDs are the tracker's own.
 */
export type TicketTracker = {
  /** The ticket as it stands: its labels, its human input, the factory's replies, its conversation. */
  read(ticket: TicketRef): Promise<SubjectView>;
  /**
   * Whether `actor`, as the tracker names a person (a GitHub login, a Jira account ID), may direct
   * the factory on the ticket: give it human input, and the go.
   */
  mayDirect(ticket: TicketRef, actor: string): Promise<boolean>;
  /**
   * Whether the subject may have changed since the last poll's `tags`, by conditional requests
   * where the tracker takes them, which cost nothing when nothing changed; with the tags for the
   * next poll, and the share of its rate limit left, where it says. A tracker without them answers
   * `changed` every time, and the runner reads it all.
   */
  changed(ticket: TicketRef, ask: PollAsk): Promise<{ changed: boolean; tags: PollTags; share?: number }>;
  /**
   * Whether `changed` takes conditional requests: polling follows its schedule then (lib/listen.ts);
   * a tracker without them is read every 30 s.
   */
  readonly conditional: boolean;
  /** How long a failed call's `error` says to wait, in ms, as a rate limit does; undefined for any other error. */
  retryAfter(error: unknown): number | undefined;
  /** Shows a person that the run saw their entry, with 👀, where the tracker has reactions; once is enough. */
  seen(ticket: TicketRef, entry: SeenEntry): Promise<void>;
  /** Posts a comment, as a working comment or a reply; returns its ID. */
  comment(ticket: TicketRef, body: string): Promise<number>;
  /** Replaces a comment's body, as the router rewrites a working comment; false when it's gone. */
  updateComment(ticket: TicketRef, id: number, body: string): Promise<boolean>;
  /** Deletes a comment; one that's gone already is fine. */
  deleteComment(ticket: TicketRef, id: number): Promise<void>;
  addLabel(ticket: TicketRef, label: string): Promise<void>;
  /**
   * Removes a label; a label that isn't there is fine. Returns whether this call removed it, so of
   * two callers at once only one takes it.
   */
  removeLabel(ticket: TicketRef, label: string): Promise<boolean>;
  /** Replaces the ticket's body, as a plan does. */
  editBody(ticket: TicketRef, body: string): Promise<void>;
  /** The ticket as a retro looks back on it: more than `read` returns, and only for the retro. */
  readHistory(ticket: TicketRef): Promise<TicketHistory>;
  /**
   * Files a new ticket in `repo`'s tracker with `labels`, which it makes where they must exist
   * first; with `parent`, as its tracker's own child of that ticket: a sub-issue, a subtask.
   */
  create(
    repo: TargetRepo,
    ticket: { title: string; body: string; labels: string[]; parent?: TicketRef },
  ): Promise<TicketRef>;
  /** The open tickets in `repo`'s tracker that have `label`: up to 100. */
  openTickets(repo: TargetRepo, label: string): Promise<OpenTicket[]>;
  /** The tickets in `repo`'s tracker that match `query`, newest first: up to 100. */
  find(repo: TargetRepo, query: TicketQuery): Promise<FoundTicket[]>;
  /** How a PR or comment in `from` names the ticket. */
  reference(ticket: TicketRef, from: TargetRepo): string;
};
