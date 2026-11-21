// The folder of inputs a retro's run collects for its agent, before the agent starts. Apart from
// lib/retro.ts, as the router and the webhook receiver have no use for it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadLog } from "./artifacts.ts";
import type { Asf, GitHub } from "./github.ts";
import { readTag } from "./reply.ts";
import { factoryRuns, retroSignals, type ClosedTicket, type Entry, type RetroSources } from "./retro.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";

/** One comment, review or review comment, under a heading of its author and time. */
const renderEntry = (entry: Entry, extra = ""): string =>
  `### ${entry.author}${entry.byApp ? " (the factory)" : ""}${extra} · ${entry.createdAt}\n\n${entry.url}\n\n${entry.body.trim() || "(no text)"}\n`;

const section = (title: string, items: string[]): string =>
  `## ${title}\n\n${items.length ? items.join("\n") : "None.\n"}`;

function renderPr(pr: RetroSources): string {
  const state = { OPEN: "open", CLOSED: "closed without merging", MERGED: "merged" }[pr.state];
  return [
    `# PR #${String(pr.number)}: ${pr.title}\n`,
    `${pr.url}, from \`${pr.headRef}\` by ${pr.author}, opened ${pr.createdAt}, ${state}.`,
    `Labels: ${pr.labels.join(", ") || "none"}.\n`,
    `## Body\n\n${pr.body.trim() || "(empty)"}\n`,
    section(
      "Comments",
      pr.comments.map((c) => renderEntry(c)),
    ),
    section(
      "Reviews",
      pr.reviews.map((r) => renderEntry(r, ` · ${r.state} on ${r.commit ?? "an unknown commit"}`)),
    ),
    section(
      "Review threads",
      pr.threads.map(
        (t) =>
          `### ${t.path}:${String(t.line ?? "?")}${t.resolved ? " (resolved)" : ""}\n\n${t.comments.map((c) => renderEntry(c).replace(/^###/, "####")).join("\n")}`,
      ),
    ),
  ].join("\n");
}

function renderCi(pr: RetroSources): string {
  const commits = pr.commits.map(
    (c) =>
      `## ${c.oid} ${c.message}: ${c.ci ?? "no CI"}\n\n${c.committedAt}\n${c.checks.map((check) => `\n- ${check.name}: ${check.result}${check.url ? ` ${check.url}` : ""}`).join("")}\n`,
  );
  return [`# CI on PR #${String(pr.number)}, oldest commit first\n`, ...commits].join("\n");
}

function renderTicket(ticket: ClosedTicket): string {
  const changes = ticket.labelHistory.map((c) => `- ${c.createdAt}: ${c.actor} ${c.action} \`${c.label}\``);
  return [
    `# Ticket #${String(ticket.number)}: ${ticket.title}\n`,
    `${ticket.url}. Labels: ${ticket.labels.join(", ") || "none"}.${ticket.lastEditedAt ? ` Body last edited ${ticket.lastEditedAt}.` : ""}\n`,
    `## Body, with its plan\n\n${ticket.body.trim() || "(empty)"}\n`,
    section(
      "Comments",
      ticket.comments.map((c) => renderEntry(c)),
    ),
    `## Label history\n\n${changes.length ? changes.join("\n") : "None."}\n`,
  ].join("\n");
}

/**
 * Collects what the retro on PR `subject` looks back on into `dir`, before its agent starts: the
 * PR, its CI, the tickets it closes, and the Sandcastle log of each run whose reply is on them.
 * A log Actions no longer has, past its retention, is listed in the README as missing.
 */
export async function gatherInputs(gh: GitHub, asf: Asf, subject: SubjectRef, dir: string): Promise<void> {
  const sources = await gh.readRetroSources(subject);
  // This run's working comment is no input of its own.
  const inputs = (entries: Entry[]) =>
    entries.filter((e) => !(e.byApp && readTag(e.body).kind === "working"));
  sources.comments = inputs(sources.comments);
  for (const ticket of sources.tickets) ticket.comments = inputs(ticket.comments);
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
  const readme = [
    `# Retro on ${describeSubject(subject)}\n`,
    `What went wrong on it: ${retroSignals(sources).join(", ") || "nothing the factory checks for"}.\n`,
    "## Files\n",
    "- `pr.md`: the PR's body, comments, reviews and review threads.",
    "- `ci.md`: the CI results of each of its commits.",
    ...(tickets.length ? tickets : ["- It closes no ticket."]),
    "",
    "## Factory runs, by the tags of their replies\n",
    ...(logs.length ? logs : ["None with a log."]),
    ...(missing.length ? ["", "### Missing logs\n", ...missing] : []),
    "",
  ].join("\n");
  await writeFile(join(dir, "README.md"), readme);
}
