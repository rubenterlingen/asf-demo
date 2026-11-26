// The folder of inputs a retro's run collects for its agent, before the agent starts: what it looks
// back on, and the retro work still open, which its proposals mustn't repeat. Apart from
// lib/retro.ts, as the router and the webhook receiver have no use for it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadLog } from "./artifacts.ts";
import { readTag } from "./reply.ts";
import type { Asf, GitHub } from "./github.ts";
import type { Preparation } from "./prepare.ts";
import {
  factoryRuns,
  readRetro,
  RETRO_BRANCH,
  retroSignals,
  type Entry,
  type LeftOut,
  type Sift,
  type SiftedSources,
  type SiftedTicket,
} from "./retro.ts";
import { describeSubject, subjectName, type SubjectRef } from "./subject.ts";
import type { OpenTicket } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";
import type { Pull } from "./github.ts";
import type { TrackerOf } from "./tracker.ts";
import { RETRO_TICKET } from "./labels.ts";
import { element, escapeText, inline, type Attrs } from "./xml.ts";

/**
 * One comment, review or review comment as a tag, in the XML of lib/xml.ts. A reply of the
 * factory's has its hidden tag's run, task and mark as attributes instead of the tag.
 */
function renderEntry(name: string, entry: Entry, extra: Attrs = {}): string {
  const ending = entry.byApp ? readTag(entry.body) : undefined;
  const reply = ending?.kind === "reply" ? ending.tag : undefined;
  return element(
    name,
    {
      author: entry.author,
      factory: entry.byApp ? true : undefined,
      association: entry.association,
      ...extra,
      run: reply?.run,
      task: reply?.task ?? undefined,
      mark: reply?.mark ?? undefined,
      url: entry.url,
      created: entry.createdAt,
    },
    escapeText((ending?.text ?? entry.body).trim()),
  );
}

/** The title, or an omitted one: the sift left it out. */
const titleOf = (item: Sift & { title: string }): string =>
  item.textLeftOut ? element("title", { omitted: true }) : inline("title", item.title);

/** The body, or an omitted one: the sift left it out, as another's. */
const bodyOf = (item: Sift & { body: string }): string =>
  item.textLeftOut ? element("body", { omitted: true }) : element("body", {}, escapeText(item.body.trim()));

/** What the sift left out of a list: the count of those by others, when there are any. */
const leftOut = ({ comments, reviews, reviewComments }: LeftOut): string[] =>
  comments + reviews + reviewComments
    ? [element("left_out", { comments, reviews, review_comments: reviewComments })]
    : [];

function renderPr(pr: SiftedSources): string {
  const state = { OPEN: "open", CLOSED: "closed", MERGED: "merged" }[pr.state];
  const threads = pr.threads.map((t) =>
    element(
      "review_thread",
      { path: t.path, line: t.line ?? undefined, resolved: t.resolved },
      t.comments.map((c) => renderEntry("review_comment", c)).join("\n"),
    ),
  );
  return `${element(
    "pr",
    {
      number: pr.number,
      url: pr.url,
      head_ref: pr.headRef,
      author: pr.author,
      created: pr.createdAt,
      state,
      labels: pr.labels.join(",") || undefined,
    },
    [
      titleOf(pr),
      bodyOf(pr),
      ...pr.comments.map((c) => renderEntry("comment", c)),
      ...pr.reviews.map((r) =>
        renderEntry("review", r, { state: r.state.toLowerCase(), commit: r.commit ?? undefined }),
      ),
      ...threads,
      ...leftOut(pr.left),
    ].join("\n"),
  )}\n`;
}

function renderCi(pr: SiftedSources): string {
  const commits = pr.commits.map((c) =>
    element(
      "commit",
      {
        oid: c.oid,
        message: c.message,
        merge: c.merge ? true : undefined,
        ci: c.ci ?? "none",
        committed: c.committedAt,
      },
      c.checks
        .map((check) =>
          element("check", { name: check.name, result: check.result, url: check.url ?? undefined }),
        )
        .join("\n") || undefined,
    ),
  );
  return `${element("ci", { pr: pr.number, order: "oldest commit first" }, commits.join("\n"))}\n`;
}

function renderTicket(ticket: SiftedTicket): string {
  const changes = ticket.labelHistory.map((c) =>
    element("label_change", { created: c.createdAt, actor: c.actor, action: c.action, label: c.label }),
  );
  return `${element(
    "ticket",
    {
      key: ticket.key,
      url: ticket.url,
      labels: ticket.labels.join(",") || undefined,
      last_edited: ticket.lastEditedAt ?? undefined,
    },
    [
      titleOf(ticket),
      bodyOf(ticket),
      ...ticket.comments.map((c) => renderEntry("comment", c)),
      ...changes,
      ...leftOut(ticket.left),
    ].join("\n"),
  )}\n`;
}

/** The open retro tickets, of the target's tracker and the factory's, and the open retro PRs. */
function renderOpenWork(tickets: { tracker: string; ticket: OpenTicket }[], pulls: Pull[]): string {
  const entries = [
    ...tickets.map(({ tracker, ticket }) =>
      element(
        "retro_ticket",
        { tracker, key: ticket.ticket.key, url: ticket.url },
        [inline("title", ticket.title), element("body", {}, escapeText(ticket.body.trim()))].join("\n"),
      ),
    ),
    ...pulls.map((pull) =>
      element(
        "retro_pr",
        { number: pull.number, head_ref: pull.headRef, url: pull.url },
        element("body", {}, escapeText(pull.body.trim())),
      ),
    ),
  ];
  return `${element("open_retro_work", {}, entries.join("\n") || undefined)}\n`;
}

/** Whether the sift left anything out of a PR or ticket. */
const leftAny = ({ left, textLeftOut }: Sift): boolean =>
  textLeftOut || left.comments + left.reviews + left.reviewComments > 0;

/**
 * Collects what the retro on PR `subject` looks back on into `dir`: the PR, its CI, the tickets it
 * closes, and the Sandcastle log of each run whose reply is on them. Only the words a retro sees
 * go in (lib/retro.ts); a log Actions no longer has, and a list cut at the read's limit, are
 * listed in the README.
 */
export async function gatherInputs(
  gh: GitHub,
  trackers: Trackers,
  asf: Asf,
  subject: SubjectRef,
  dir: string,
  factory: () => Promise<TrackerOf>,
): Promise<void> {
  const sources = await readRetro(gh, trackers, subject);
  await mkdir(join(dir, "logs"), { recursive: true });
  const own = await factory();
  const openTickets = [
    ...(await trackers.default(subject.repo).openTickets(subject.repo, RETRO_TICKET)).map((ticket) => ({
      tracker: "target",
      ticket,
    })),
    ...(await own.tracker.openTickets(own.repo, RETRO_TICKET)).map((ticket) => ({
      tracker: "factory",
      ticket,
    })),
  ];
  const openPulls = (await gh.openPulls(subject.repo)).filter((pull) =>
    pull.headRef.startsWith(RETRO_BRANCH),
  );
  await writeFile(join(dir, "open-retro-work.md"), renderOpenWork(openTickets, openPulls));
  await writeFile(join(dir, "pr.md"), renderPr(sources));
  await writeFile(join(dir, "ci.md"), renderCi(sources));
  for (const ticket of sources.tickets) {
    await writeFile(join(dir, `ticket-${ticket.key}.md`), renderTicket(ticket));
  }

  const logs: string[] = [];
  const missing: string[] = [];
  for (const run of factoryRuns(sources)) {
    const line = `- ${run.run}: ${run.task ?? "a task"} on ${subjectName(run.on)}`;
    if (await downloadLog(asf, run.run, join(dir, "logs", run.run)))
      logs.push(`${line}: \`logs/${run.run}/\``);
    else missing.push(`${line}: no log: Actions keeps them 30 days, and a run that stopped early has none`);
  }

  const tickets = sources.tickets.map(
    (t) =>
      `- \`ticket-${t.key}.md\`: ticket ${subjectName(t.key)}, which the PR closes: its body and plan, comments and label history.`,
  );
  const sifted = leftAny(sources) || sources.tickets.some(leftAny);
  const readme = [
    `# Retro on ${describeSubject(subject)}\n`,
    `What went wrong on it: ${retroSignals(sources).join(", ") || "nothing the factory checks for"}.\n`,
    "## Files\n",
    "The files are XML, and every text in them is escaped.",
    "",
    "- `pr.md`: the PR's body, comments, reviews and review threads.",
    "- `ci.md`: the CI results of each of its commits.",
    `- \`open-retro-work.md\`: the open retro tickets, in this repo's ticket tracker (\`tracker="target"\`) and in ${asf.repo}'s (\`tracker="factory"\`), and this repo's open retro PRs.`,
    ...(tickets.length ? tickets : ["- It closes no ticket."]),
    ...(sifted
      ? [
          "",
          'Words by people outside the repo, who don\'t direct the factory, are left out of every file here: a tag with `omitted="true"` has no text, and `<left_out>` counts their comments.',
        ]
      : []),
    ...(sources.truncated.length
      ? ["", "## Lists cut at the read's limit of 100\n", ...sources.truncated.map((list) => `- ${list}`)]
      : []),
    "",
    "## Factory runs, by the tags of their replies\n",
    ...(logs.length ? logs : ["None with a log."]),
    ...(missing.length ? ["", "### Missing logs\n", ...missing] : []),
    "",
  ].join("\n");
  await writeFile(join(dir, "README.md"), readme);
}

/** The retro's preparation: the inputs, which hold the open retro work of both ticket trackers. */
export const prepareRetro: Preparation = async ({ gh, trackers, asf, subject, dir, factory }) => {
  await gatherInputs(gh, trackers, asf, subject, dir, factory);
  return {
    promptArgs: {
      INPUTS: dir,
      ASF_REPO: asf.repo,
      BRANCH: `${RETRO_BRANCH}${subject.key}`,
    },
    secrets: {},
  };
};
