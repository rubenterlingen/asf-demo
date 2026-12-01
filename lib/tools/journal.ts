// A task's journal of the writes its factory tool server made, one JSON line each: the server reads
// it on every call, as the agent's CLI may start it afresh, and the runner reads what the task did.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ToolName } from "./scope.ts";

/** A write the task made: its tool, its arguments as the agent gave them, and what it returned. */
export type Done = { tool: ToolName; args: Record<string, unknown>; result: unknown };

/** The writes the task has made, oldest first; none before its first. */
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

/** The PR the task staged with open_pr: its last one, which the runner opens or puts on the open one. */
export function stagedPr(file: string): { title: string; body: string } | undefined {
  const done = readJournal(file).findLast((d) => d.tool === "open_pr");
  return (done?.result as { staged?: { title: string; body: string } } | undefined)?.staged;
}

/** The task's hand-offs, in order: each task, and the ticket it names, when it does. */
export function handOffs(file: string): { task: string; on?: string }[] {
  return readJournal(file)
    .filter((d) => d.tool === "hand_off")
    .map((d) => (d.result as { handedOff: string; on: string } | undefined) ?? { handedOff: "", on: "" })
    .map((r) => ({ task: r.handedOff, on: r.on }));
}
