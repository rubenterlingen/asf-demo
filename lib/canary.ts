// The canary: proves the factory works end to end with real GitHub, Vercel and Redis. It adds
// agent:smoke to asf-demo's ticket #44 as the App, so GitHub sends its own signed webhook to the
// receiver, which starts a smoke run; it times what follows by GitHub's clock, and then leaves #44
// as it found it: no label, and none of the run's comments.
import { setTimeout as sleep } from "node:timers/promises";
import type { Asf, CommentEntry, GitHub } from "./github.ts";
import { readTag } from "./reply.ts";
import { ownerRunId } from "./runs.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";

/** The canary's ticket in asf-demo: open, and with no label but the one the canary adds. */
export const CANARY_TICKET = 44;
export const SMOKE_LABEL = "agent:smoke";

/** The limits, in seconds by GitHub's clock. */
const WORKING_WITHIN_S = 10;
const REPLY_WITHIN_S = 180;
/** How long after the reply the run's end may take to delete its working comment. */
const CLEANUP_GRACE_S = 60;
/** How long after the reply the smoke run may take to complete, so its log can be read. */
const RUN_DONE_WITHIN_S = 180;
/** How many reads the label may take to show in the ticket's timeline. */
const LABEL_READS = 10;
/** The wait between two reads. A smoke run's working comment lives 20 s or more: a read each second sees it. */
const POLL_MS = 1000;

export const CHECKS = {
  working: `Working comment within ${String(WORKING_WITHIN_S)} s of the label`,
  reply: `Reply within ${String(REPLY_WITHIN_S / 60)} minutes of the label`,
  cleanup: "No working comment left after the reply",
  redis: "No Redis error in the smoke run's log",
} as const;

/**
 * What the end step logs when Redis fails (lib/lock.ts, lib/router.ts). Only the end step uses
 * Redis in a smoke job, so the whole job's log is searched.
 */
const REDIS_ERROR =
  /goes on without its lock|(?:Renewing|Releasing) \S+ failed|is no longer this route's lock|RedisError/;

export type Check = { name: string; result: "pass" | "fail" | "skipped"; detail?: string };

export type CanaryReport = {
  /** Seconds from the label, by GitHub's clock; undefined for what never came. */
  timings: { working?: number; runStart?: number; reply?: number };
  checks: Check[];
  /** What stopped the canary, or failed as it tidied #44. */
  errors: unknown[];
};

export type CanaryOptions = {
  /** The App's client for asf-demo, which labels the ticket and reads and deletes its comments. */
  gh: GitHub;
  appLogin: string;
  /** asf-demo, with a client that reads its runs and their logs. */
  asf: Asf;
  /** The canary's ticket. */
  subject: SubjectRef;
  /** The wait between two reads, in ms; POLL_MS by default. */
  pollMs?: number;
  /** Stops the canary, as a cancelled job does; it still tidies #44. */
  signal?: AbortSignal;
};

/** Whether every check passed, and nothing stopped the canary. */
export const passed = (report: CanaryReport): boolean =>
  !report.errors.length && report.checks.every((check) => check.result === "pass");

/** What the canary found on the ticket, for the tidy-up: the label's time and the smoke run's ID. */
type Found = { labelAt?: string; runId?: number };

/** Runs the canary once; #44 is tidied again whatever happens. */
export async function canary(options: CanaryOptions): Promise<CanaryReport> {
  const report: CanaryReport = { timings: {}, checks: [], errors: [] };
  const found: Found = {};
  try {
    found.labelAt = await addLabel(options);
    const replied = await waitForReply(options, found.labelAt, report, found);
    if (replied) await checkLog(options, replied, report);
  } catch (error) {
    report.errors.push(error);
  } finally {
    for (const tidy of [
      () => options.gh.removeLabel(options.subject, SMOKE_LABEL),
      () => tidyUp(options, found),
    ]) {
      try {
        await tidy();
      } catch (error) {
        report.errors.push(error);
      }
    }
  }
  return report;
}

const seconds = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 1000;

const waitFor = (options: CanaryOptions) =>
  sleep(options.pollMs ?? POLL_MS, undefined, { signal: options.signal });

const check = (report: CanaryReport, name: string, ok: boolean | undefined, detail?: string) => {
  report.checks.push({ name, result: ok === undefined ? "skipped" : ok ? "pass" : "fail", detail });
};

/** Adds the label, and returns when it was added by the ticket's timeline. */
async function addLabel(options: CanaryOptions): Promise<string> {
  const { gh, subject } = options;
  // A label a cancelled canary left: adding it again would send no webhook.
  if ((await gh.labels(subject)).includes(SMOKE_LABEL)) await gh.removeLabel(subject, SMOKE_LABEL);
  const before = await gh.labeledAt(subject, SMOKE_LABEL);
  await gh.addLabel(subject, SMOKE_LABEL);
  let labelAt = await gh.labeledAt(subject, SMOKE_LABEL);
  for (let i = 1; labelAt === before && i < LABEL_READS; i++) {
    await waitFor(options);
    labelAt = await gh.labeledAt(subject, SMOKE_LABEL);
  }
  if (labelAt === undefined || labelAt === before) {
    throw new Error(`${describeSubject(subject)}'s timeline doesn't show ${SMOKE_LABEL} added.`);
  }
  return labelAt;
}

/** The smoke runs on the ticket created since the label, newest first, by their run-name. */
async function smokeRuns({ asf, subject }: CanaryOptions, labelAt: string) {
  return (await asf.gh.runsSince(asf.repo, "smoke.yml", labelAt)).filter((run) =>
    run.title.startsWith(`smoke · ${describeSubject(subject)} · `),
  );
}

/**
 * Waits for the reply of the smoke run the label started, and checks the working comment before
 * it and after it. Returns that run and its reply's time, or undefined without a reply.
 */
async function waitForReply(
  options: CanaryOptions,
  labelAt: string,
  report: CanaryReport,
  found: Found,
): Promise<{ runId: number; replyAt: string } | undefined> {
  const { gh, appLogin, asf, subject } = options;
  let runs: { id: number }[] = [];
  let workingAt: string | undefined;
  const read = async () => {
    const { comments, readAt } = await gh.commentsSince(subject, labelAt);
    const own = comments.filter(
      (c) => c.author === appLogin && Date.parse(c.createdAt) >= Date.parse(labelAt),
    );
    const working = own.filter((c) => readTag(c.body).kind === "working");
    for (const c of working) {
      if (!workingAt || Date.parse(c.createdAt) < Date.parse(workingAt)) workingAt = c.createdAt;
    }
    // Only the reply of a run the label started: an older run's can land in the window too.
    const replies = own.flatMap((comment) => {
      const ending = readTag(comment.body);
      const runId =
        ending.kind === "reply" && ending.tag.task === "smoke" ? ownerRunId(ending.tag.run) : undefined;
      return runId === undefined ? [] : [{ comment, runId }];
    });
    if (replies.some((r) => !runs.some((run) => run.id === r.runId)))
      runs = await smokeRuns(options, labelAt);
    const reply = replies.find((r) => runs.some((run) => run.id === r.runId));
    return { readAt, working, reply };
  };

  let state = await read();
  while (!state.reply && seconds(labelAt, state.readAt) <= REPLY_WITHIN_S) {
    await waitFor(options);
    state = await read();
  }
  const { reply } = state;
  report.timings.working = workingAt === undefined ? undefined : seconds(labelAt, workingAt);
  check(
    report,
    CHECKS.working,
    report.timings.working !== undefined && report.timings.working <= WORKING_WITHIN_S,
    report.timings.working === undefined ? "none came" : undefined,
  );
  report.timings.reply = reply ? seconds(labelAt, reply.comment.createdAt) : undefined;
  check(
    report,
    CHECKS.reply,
    report.timings.reply !== undefined && report.timings.reply <= REPLY_WITHIN_S,
    reply ? undefined : "none came",
  );

  // Without a reply, the run the label started is the first since it.
  if (!reply) runs = await smokeRuns(options, labelAt);
  found.runId = reply?.runId ?? runs.at(-1)?.id;
  if (found.runId !== undefined) {
    report.timings.runStart = seconds(labelAt, (await asf.gh.workflowRun(asf.repo, found.runId)).startedAt);
  }
  if (!reply) {
    check(report, CHECKS.cleanup, undefined, "no reply");
    if (found.runId === undefined) {
      check(
        report,
        CHECKS.redis,
        false,
        `no smoke run of ${describeSubject(subject)} by its run-name since the label`,
      );
    } else {
      check(report, CHECKS.redis, undefined, "no reply");
    }
    return undefined;
  }

  const replyAt = reply.comment.createdAt;
  while (state.working.length && seconds(replyAt, state.readAt) <= CLEANUP_GRACE_S) {
    await waitFor(options);
    state = await read();
  }
  check(
    report,
    CHECKS.cleanup,
    !state.working.length,
    state.working.length
      ? `left after ${String(CLEANUP_GRACE_S)} s: ${state.working.map((c) => String(c.id)).join(", ")}`
      : undefined,
  );
  return { runId: reply.runId, replyAt };
}

/** Waits for the smoke run to complete, and checks its log for Redis errors. */
async function checkLog(
  options: CanaryOptions,
  { runId, replyAt }: { runId: number; replyAt: string },
  report: CanaryReport,
): Promise<void> {
  const { asf } = options;
  let run = await asf.gh.workflowRun(asf.repo, runId);
  while (run.status !== "completed" && seconds(replyAt, run.readAt) <= RUN_DONE_WITHIN_S) {
    await waitFor(options);
    run = await asf.gh.workflowRun(asf.repo, runId);
  }
  if (run.status !== "completed") {
    const within = `${String(RUN_DONE_WITHIN_S / 60)} minutes`;
    check(report, CHECKS.redis, false, `run ${String(runId)} didn't complete within ${within} of the reply`);
    return;
  }
  const errors = (await asf.gh.runLog(asf.repo, runId)).split("\n").filter((line) => REDIS_ERROR.test(line));
  check(report, CHECKS.redis, !errors.length, errors.length ? errors.map(cell).join("<br>") : undefined);
}

/** Deletes the smoke run's reply and its working comments, so the ticket stays empty. */
async function tidyUp({ gh, appLogin, subject }: CanaryOptions, { labelAt, runId }: Found): Promise<void> {
  if (labelAt === undefined || runId === undefined) return;
  const { comments } = await gh.commentsSince(subject, labelAt);
  const ofRun = (comment: CommentEntry) => {
    const ending = readTag(comment.body);
    const owner =
      ending.kind === "reply" ? ending.tag.run : ending.kind === "working" ? ending.run : undefined;
    return owner !== undefined && ownerRunId(owner) === runId;
  };
  for (const comment of comments) {
    if (comment.author === appLogin && ofRun(comment)) await gh.deleteComment(subject.repo, comment.id);
  }
}

/** A log line as a table cell's text: what Markdown would read as a cell's end, code or HTML, escaped. */
const cell = (line: string): string =>
  line
    .trim()
    .replace(/[\\|`]/g, (c) => `\\${c}`)
    .replace(/</g, "&lt;");

/** The report as Markdown, for the job's summary. */
export function summary(report: CanaryReport, subject: SubjectRef): string {
  const time = (s: number | undefined) => (s === undefined ? "none" : `${String(Math.round(s))} s`);
  const lines = [
    `## Canary on ${describeSubject(subject)}`,
    "",
    "| From the label to | By GitHub's clock |",
    "| --- | --- |",
    `| the working comment | ${time(report.timings.working)} |`,
    `| the smoke run's start | ${time(report.timings.runStart)} |`,
    `| the reply | ${time(report.timings.reply)} |`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...report.checks.map(
      (check) => `| ${check.name} | ${check.result}${check.detail ? `: ${check.detail}` : ""} |`,
    ),
  ];
  if (report.errors.length) {
    lines.push("", "Errors:", "", ...report.errors.map((error) => `- ${String(error)}`));
  }
  return `${lines.join("\n")}\n`;
}
