// The run's journal of the writes its ASF tool server made, one JSON line each: the server reads
// it on every call, as the agent's CLI may start it afresh, and End reads what the run did.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { ToolName } from "./scope.ts";

/** A write the run made: its tool, its arguments as the agent gave them, and what it returned. */
export type Done = { tool: ToolName; args: Record<string, unknown>; result: unknown };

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
