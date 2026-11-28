// The factory's config of its target repos' ticket trackers, and the tracker each ticket lives in. Node's
// own modules only: the webhook receiver reads it too.
import { githubIssues, type GitHub } from "./github.ts";
import { connectJira, jiraCredentialsFromEnv, type JiraConfig, type JiraTracker } from "./jira.ts";
import { GITHUB_KEY, JIRA_KEY, repoPath, subjectName, type SubjectRef, type TargetRepo } from "./subject.ts";
import type { TicketTracker } from "./tracker.ts";

/** A ticket tracker in the factory's config: a repo's own GitHub Issues, or a Jira project. */
export type TrackerConfig = { kind: "github-issues" } | JiraConfig;

/**
 * Each target repo's ticket trackers, by owner/name. The factory acts on the events of every one of them;
 * the first is the repo's default ticket tracker, where a write that follows no ticket goes, as a
 * retro's tickets. A repo that isn't here has its GitHub Issues alone.
 */
export const TARGETS: Readonly<Record<string, readonly TrackerConfig[]>> = {
  "rubenterlingen/portfolio": [
    { kind: "github-issues" },
    { kind: "jira", site: "rubenterlingen.atlassian.net", project: "POR" },
  ],
};

/** A repo's ticket trackers, its default first. */
export const trackersOf = (repo: TargetRepo): readonly TrackerConfig[] =>
  TARGETS[repoPath(repo)] ?? [{ kind: "github-issues" }];

const jiraOf = (repo: TargetRepo): JiraConfig[] =>
  trackersOf(repo).filter((config): config is JiraConfig => config.kind === "jira");

/**
 * The tracker a subject lives in, by its key: a number is GitHub's, as every PR is; a Jira key is
 * the Jira project's its prefix names, when the repo's config has it.
 */
export function trackerConfigOf(subject: SubjectRef): TrackerConfig {
  if (GITHUB_KEY.test(subject.key)) return { kind: "github-issues" };
  const project = JIRA_KEY.exec(subject.key)?.[1];
  const jira = jiraOf(subject.repo).find((config) => config.project === project);
  if (!jira) throw new Error(`${repoPath(subject.repo)} has no ticket tracker for ${subject.key}.`);
  return jira;
}

/**
 * The target repo a Jira project's tickets belong to, by the factory's config, on `site` when a delivery
 * names it; undefined for a project the config lacks.
 */
export function repoOfJiraProject(project: string, site?: string): TargetRepo | undefined {
  const entry = Object.entries(TARGETS).find(([, configs]) =>
    configs.some(
      (c) => c.kind === "jira" && c.project === project && (site === undefined || c.site === site),
    ),
  );
  if (!entry) return undefined;
  const [owner = "", name = ""] = entry[0].split("/");
  return { owner, name };
}

/**
 * How a PR names a ticket, as its tracker links the two: `Closes #42` as the body's first line on
 * GitHub, and on Jira a title that starts with the ticket's key, as Jira's GitHub integration
 * reads it.
 */
export function prNaming(ticket: SubjectRef): { titlePrefix: string } | { bodyLine: string } {
  return trackerConfigOf(ticket).kind === "jira"
    ? { titlePrefix: ticket.key }
    : { bodyLine: `Closes ${subjectName(ticket.key)}` };
}

/** How the PR names the ticket, as a sentence for implement's prompt. */
export function prNamingText(ticket: SubjectRef): string {
  const naming = prNaming(ticket);
  return "bodyLine" in naming
    ? `The body's first line is \`${naming.bodyLine}\``
    : `The title starts with the ticket's key, \`${naming.titlePrefix}\``;
}

/** The PR's title and body, with the ticket named as its tracker links them (`prNaming`). */
export function namingTicket(pr: { title: string; body: string }, ticket: SubjectRef): typeof pr {
  const naming = prNaming(ticket);
  if ("bodyLine" in naming) return pr;
  const named = new RegExp(`^${naming.titlePrefix}\\b`).test(pr.title);
  return named ? pr : { ...pr, title: `${naming.titlePrefix} ${pr.title}` };
}

/**
 * The tickets a PR names, by each of its repo's trackers: those GitHub's closing references name
 * (`closes`), and the Jira keys its title starts with, of the projects the factory's config has.
 */
export function ticketsOfPr(repo: TargetRepo, pr: { title: string; closes: string[] }): SubjectRef[] {
  const projects = new Set(jiraOf(repo).map((config) => config.project));
  const leading = /^\s*((?:[A-Z][A-Z0-9_]*-[1-9]\d*[\s,:]*)+)/.exec(pr.title)?.[1] ?? "";
  const keys = [...leading.matchAll(/[A-Z][A-Z0-9_]*-[1-9]\d*/g)]
    .map(([key]) => key)
    .filter((key) => projects.has(JIRA_KEY.exec(key)?.[1] ?? ""));
  return [...new Set([...pr.closes, ...keys])].map((key) => ({ repo, key }));
}

/** The ticket trackers of a target repo, connected as they're needed. */
export type Trackers = {
  /** The tracker a subject lives in. */
  of(subject: SubjectRef): TicketTracker;
  /** The repo's default ticket tracker: where a write that follows no ticket goes. */
  default(repo: TargetRepo): TicketTracker;
  /** Each of the repo's ticket trackers, its default first. */
  all(repo: TargetRepo): TicketTracker[];
};

/**
 * The trackers, with `gh` for GitHub Issues and Jira's credentials from `env` (lib/jira.ts), read
 * only when a Jira ticket comes up.
 */
export function connectTrackers(
  gh: GitHub,
  env: NodeJS.ProcessEnv = process.env,
): Trackers & {
  /** A Jira project's tracker, as the webhook receiver needs it to know the factory's own events. */
  jira(config: JiraConfig): JiraTracker;
} {
  const github = githubIssues(gh);
  const jiras = new Map<string, JiraTracker>();
  const jira = (config: JiraConfig): JiraTracker => {
    const id = `${config.site} ${config.project}`;
    let tracker = jiras.get(id);
    if (!tracker) {
      tracker = connectJira(config, jiraCredentialsFromEnv(env));
      jiras.set(id, tracker);
    }
    return tracker;
  };
  const connect = (config: TrackerConfig): TicketTracker => (config.kind === "jira" ? jira(config) : github);
  return {
    of: (subject) => connect(trackerConfigOf(subject)),
    default: (repo) => connect(trackersOf(repo)[0] ?? { kind: "github-issues" }),
    all: (repo) => trackersOf(repo).map(connect),
    jira,
  };
}
