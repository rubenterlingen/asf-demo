// What the canary and the live test share: their checks, GitHub's clock, the wait between two
// reads, and the Markdown of their job summaries.
import { setTimeout as sleep } from "node:timers/promises";

/** One check: its result, why when it isn't a pass, and how long it took by GitHub's clock, in s. */
export type Check = { name: string; result: "pass" | "fail" | "skipped"; detail?: string; seconds?: number };

/** What a run of checks found, and what stopped it or failed as it tidied up. */
export type Checked = { checks: Check[]; errors: unknown[] };

/** Whether no check failed, and nothing stopped the run: a skipped check had nothing to check. */
export const passed = (report: Checked): boolean =>
  !report.errors.length && report.checks.every((check) => check.result !== "fail");

/** Adds a check: a pass for true, a fail for false, skipped for undefined. */
export function addCheck(
  report: Checked,
  name: string,
  ok: boolean | undefined,
  detail?: string,
  seconds?: number,
): void {
  report.checks.push({
    name,
    result: ok === undefined ? "skipped" : ok ? "pass" : "fail",
    ...(detail === undefined ? {} : { detail }),
    ...(seconds === undefined ? {} : { seconds }),
  });
}

/** Seconds from one of GitHub's times to another. */
export const seconds = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 1000;

/** Waits `ms` between two reads; a cancelled run's signal ends the wait with an AbortError. */
export const pause = (ms: number, signal?: AbortSignal): Promise<void> => sleep(ms, undefined, { signal });

/** Text as a table cell: what Markdown would read as a cell's end, code or HTML, escaped. */
export const cell = (text: string): string =>
  text
    .trim()
    .replace(/[\\|`]/g, (c) => `\\${c}`)
    .replace(/</g, "&lt;");

/** A check's result, as its table cell says it: `pass`, or `fail: <why>`. */
export const resultCell = (check: Check): string =>
  `${check.result}${check.detail ? `: ${check.detail}` : ""}`;

/** The errors that stopped a run, as Markdown lines; none when there are none. */
export const errorLines = (report: Checked): string[] =>
  report.errors.length ? ["", "Errors:", "", ...report.errors.map((error) => `- ${String(error)}`)] : [];
