// The run's journal of the writes its factory tool server made, one JSON line each: the server reads
// it on every call, as the agent's CLI may start it afresh, and End reads what the run did.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { refText, type CommentRef } from "../reply.ts";
import type { ToolName } from "./scope.ts";

/**
 * A write the run made: its tool, its arguments as the agent gave them, what it returned, and the
 * run attempt that made it, by its name in the replies' tags: an earlier try's, for a retry.
 */
export type Done = { tool: ToolName; args: Record<string, unknown>; result: unknown; run?: string };

/** The writes the run has made, oldest first; none before its first. */
export function readJournal(file: string): Done[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Done);
}

export function addToJournal(file: string, done: Done): void {
  appendFileSync(file, `${JSON.stringify(done)}\n`);
}

/** The PR the run staged with open_pr: its last one, which End opens or puts on the open one. */
export function stagedPr(file: string): { title: string; body: string } | undefined {
  const done = readJournal(file).findLast((d) => d.tool === "open_pr");
  return (done?.result as { staged?: { title: string; body: string } } | undefined)?.staged;
}

/**
 * The artifact that carries a run's journal to its retry: one per subject, task and chain of tries.
 * A chain is known by its working comment, which the router posts for the input that starts it and
 * each try hands to the next, as its run-name says (`comment <ref>`).
 */
export const journalArtifact = (subject: string, task: string, comment: CommentRef): string =>
  `factory-journal-${subject.replace(/[^\w-]/g, "-")}-${task}-${refText(comment)}`;

/** What earlier tries did, by run tag, for a retry's prompt; undefined when they did nothing. */
export function earlierWrites(done: Done[]): string | undefined {
  if (!done.length) return undefined;
  const cut = (value: unknown) =>
    JSON.stringify(value, (_, v: unknown) =>
      typeof v === "string" && v.length > 80 ? `${v.slice(0, 80)}…` : v,
    );
  const lines = done.map((d) => `- ${d.run ?? "an earlier try"}: ${d.tool} ${cut(d.args)}`);
  return [
    "An earlier try of this run already made these writes, by its run tag. They stand: build on them, and make none of them again, as the tools refuse an exact repeat.",
    "",
    ...lines,
  ].join("\n");
}
