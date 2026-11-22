// The folder of inputs a retro's run collects for its agent, before the agent starts, and the
// token it files retro tickets with. Apart from lib/retro.ts, as the router and the webhook
// receiver have no use for it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadLog } from "./artifacts.ts";
import type { Asf, GitHub } from "./github.ts";
import type { Preparation } from "./prepare.ts";
import {
  factoryRuns,
  readRetro,
  RETRO_BRANCH,
  retroSignals,
  type Entry,
  type Sift,
  type SiftedSources,
  type SiftedTicket,
} from "./retro.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";

/** One comment, review or review comment, under a heading of its author and time. */
const renderEntry = (entry: Entry, extra = ""): string =>
  `### ${entry.author}${entry.byApp ? " (the factory)" : ""}${extra} · ${entry.createdAt}\n\n${entry.url}\n\n${entry.body.trim() || "(no text)"}\n`;

/** A list of entries under its heading, with the count of those by others it left out. */
const section = (title: string, items: string[], left = 0, what = "comment"): string =>
  [
    `## ${title}\n`,
    ...(items.length ? items : ["None.\n"]),
    ...(left ? [`${String(left)} ${what}${left === 1 ? "" : "s"} by others left out.\n`] : []),
  ].join("\n");

/** The title, or a note that the sift left it out. */
const titleOf = (item: Sift & { title: string }): string => (item.textLeftOut ? "(left out)" : item.title);

/** The body under its heading, or a line saying the sift left it out, as another's. */
const bodyOf = (item: Sift & { body: string }, heading: string, whose: string): string =>
  item.textLeftOut
    ? `## ${heading}\n\n${whose} title and body, by someone outside the repo, are left out.\n`
    : `## ${heading}\n\n${item.body.trim() || "(empty)"}\n`;

function renderPr(pr: SiftedSources): string {
  const state = { OPEN: "open", CLOSED: "closed without merging", MERGED: "merged" }[pr.state];
  const threads = pr.threads.map(
    (t) =>
      `### ${t.path}:${String(t.line ?? "?")}${t.resolved ? " (resolved)" : ""}\n\n${t.comments.map((c) => renderEntry(c).replace(/^###/, "####")).join("\n")}`,
  );
  return [
    `# PR #${String(pr.number)}: ${titleOf(pr)}\n`,
    `${pr.url}, from \`${pr.headRef}\` by ${pr.author}, opened ${pr.createdAt}, ${state}.`,
    `Labels: ${pr.labels.join(", ") || "none"}.\n`,
    bodyOf(pr, "Body", "The PR's"),
    section(
      "Comments",
      pr.comments.map((c) => renderEntry(c)),
      pr.left.comments,
    ),
    section(
      "Reviews",
      pr.reviews.map((r) => renderEntry(r, ` · ${r.state} on ${r.commit ?? "an unknown commit"}`)),
      pr.left.reviews,
      "review",
    ),
    section("Review threads", threads, pr.left.reviewComments, "review comment"),
  ].join("\n");
}

function renderCi(pr: SiftedSources): string {
  const commits = pr.commits.map(
    (c) =>
      `## ${c.oid} ${c.message}${c.merge ? " (a merge)" : ""}: ${c.ci ?? "no CI"}\n\n${c.committedAt}\n${c.checks.map((check) => `\n- ${check.name}: ${check.result}${check.url ? ` ${check.url}` : ""}`).join("")}\n`,
  );
  return [`# CI on PR #${String(pr.number)}, oldest commit first\n`, ...commits].join("\n");
}

function renderTicket(ticket: SiftedTicket): string {
  const changes = ticket.labelHistory.map((c) => `- ${c.createdAt}: ${c.actor} ${c.action} \`${c.label}\``);
  return [
    `# Ticket #${String(ticket.number)}: ${titleOf(ticket)}\n`,
    `${ticket.url}. Labels: ${ticket.labels.join(", ") || "none"}.${ticket.lastEditedAt ? ` Body last edited ${ticket.lastEditedAt}.` : ""}\n`,
    bodyOf(ticket, "Body, with its plan", "The ticket's"),
    section(
      "Comments",
      ticket.comments.map((c) => renderEntry(c)),
      ticket.left.comments,
    ),
    `## Label history\n\n${changes.length ? changes.join("\n") : "None."}\n`,
  ].join("\n");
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
export async function gatherInputs(gh: GitHub, asf: Asf, subject: SubjectRef, dir: string): Promise<void> {
  const sources = await readRetro(gh, subject);
  await mkdir(join(dir, "logs"), { recursive: true });
  await writeFile(join(dir, "pr.md"), renderPr(sources));
  await writeFile(join(dir, "ci.md"), renderCi(sources));
  for (const ticket of sources.tickets) {
    await writeFile(join(dir, `ticket-${String(ticket.number)}.md`), renderTicket(ticket));
  }

  const logs: string[] = [];
  const missing: string[] = [];
  for (const run of factoryRuns(sources)) {
    const line = `- ${run.run}: ${run.task ?? "a task"} on #${String(run.on)}`;
    if (await downloadLog(asf, run.run, join(dir, "logs", run.run)))
      logs.push(`${line}: \`logs/${run.run}/\``);
    else missing.push(`${line}: no log: Actions keeps them 30 days, and a run that stopped early has none`);
  }

  const tickets = sources.tickets.map(
    (t) =>
      `- \`ticket-${String(t.number)}.md\`: ticket #${String(t.number)}, which the PR closes: its body and plan, comments and label history.`,
  );
  const sifted = leftAny(sources) || sources.tickets.some(leftAny);
  const readme = [
    `# Retro on ${describeSubject(subject)}\n`,
    `What went wrong on it: ${retroSignals(sources).join(", ") || "nothing the factory checks for"}.\n`,
    "## Files\n",
    "- `pr.md`: the PR's body, comments, reviews and review threads.",
    "- `ci.md`: the CI results of each of its commits.",
    ...(tickets.length ? tickets : ["- It closes no ticket."]),
    ...(sifted
      ? [
          "",
          "Words by people outside the repo, who don't direct the factory, are left out of every file here: each file says where, and counts their comments.",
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

/**
 * The retro's preparation: the inputs, and a token that can only write asf-demo's issues, for the
 * retro tickets.
 */
export const prepareRetro: Preparation = async ({ gh, asf, subject, dir, mint }) => {
  await gatherInputs(gh, asf, subject, dir);
  return {
    promptArgs: {
      INPUTS: dir,
      ASF_REPO: asf.repo,
      RETRO_BRANCH,
      BRANCH: `${RETRO_BRANCH}${String(subject.number)}`,
    },
    secrets: { ASF_TICKETS_TOKEN: await mint(asf.repo, { issues: "write" }) },
  };
};
