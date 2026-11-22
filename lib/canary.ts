// The canary: proves the factory works end to end with real GitHub, Vercel and Redis. It adds
// agent:smoke to asf-demo#44 as the App, so GitHub sends its own signed webhook to the receiver,
// which starts a smoke run; it times what follows by GitHub's clock, and takes the label off again.
import { setTimeout as sleep } from "node:timers/promises";
import type { Asf, CommentEntry, GitHub } from "./github.ts";
import { readTag, type Tag } from "./reply.ts";
import { ownerRunId } from "./runs.ts";
import { describeSubject, type SubjectRef } from "./subject.ts";

/** The canary's ticket: open, and with no label but the one the canary adds. */
export const CANARY_SUBJECT: SubjectRef = { repo: { owner: "rubenterlingen", name: "asf-demo" }, number: 44 };
export const SMOKE_LABEL = "agent:smoke";

/** The limits, in seconds by GitHub's clock. */
const WORKING_WITHIN_S = 10;
const REPLY_WITHIN_S = 180;
/** How long after the reply the run's end may take to delete its working comment. */
const CLEANUP_GRACE_S = 60;
/** How long after the reply the smoke run may take to complete, so its log can be read. */
const RUN_DONE_WITHIN_S = 180;
/** How many polls the label may take to show in the subject's timeline. */
const LABEL_POLLS = 10;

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
  /** What stopped the canary, or failed as it took the label off. */
  errors: unknown[];
};

export type CanaryOptions = {
  /** The App's client for the subject's repo, which labels and reads its comments. */
  gh: GitHub;
  appLogin: string;
  /** asf-demo, with a client that reads its runs and their logs. */
  asf: Asf;
  subject?: SubjectRef;
  /** The wait between two reads, in ms. */
  pollMs?: number;
  /** Stops the canary, as a cancelled job does; the label still comes off. */
  signal?: AbortSignal;
};

/** Whether every check passed, and nothing stopped the canary. */
export const passed = (report: CanaryReport): boolean =>
  !report.errors.length && report.checks.every((check) => check.result === "pass");

/** Runs the canary once; the label comes off again whatever happens. */
export async function canary(options: CanaryOptions): Promise<CanaryReport> {
  const { gh, subject = CANARY_SUBJECT } = options;
  const report: CanaryReport = { timings: {}, checks: [], errors: [] };
  try {
    await watch(options, subject, report);
  } catch (error) {
    report.errors.push(error);
  } finally {
    try {
      await gh.removeLabel(subject, SMOKE_LABEL);
    } catch (error) {
      report.errors.push(error);
    }
  }
  return report;
}

const seconds = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 1000;

async function watch(options: CanaryOptions, subject: SubjectRef, report: CanaryReport): Promise<void> {
  const { gh, asf, appLogin, pollMs = 2000, signal } = options;
  const wait = () => sleep(pollMs, undefined, { signal });
  const check = (name: string, ok: boolean | undefined, detail?: string) => {
    report.checks.push({ name, result: ok === undefined ? "skipped" : ok ? "pass" : "fail", detail });
  };

  // A label a cancelled canary left: adding it again would send no webhook.
  if ((await gh.labels(subject)).includes(SMOKE_LABEL)) await gh.removeLabel(subject, SMOKE_LABEL);
  const before = await gh.labeledAt(subject, SMOKE_LABEL);
  await gh.addLabel(subject, SMOKE_LABEL);
  let labelAt = await gh.labeledAt(subject, SMOKE_LABEL);
  for (let i = 1; labelAt === before && i < LABEL_POLLS; i++) {
    await wait();
    labelAt = await gh.labeledAt(subject, SMOKE_LABEL);
  }
  if (labelAt === undefined || labelAt === before) {
    throw new Error(`${describeSubject(subject)}'s timeline doesn't show ${SMOKE_LABEL} added.`);
  }

  /** The App's comments since the label: its working comments, and the smoke run's reply. */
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
    let reply: { comment: CommentEntry; tag: Tag } | undefined;
    for (const comment of own) {
      const ending = readTag(comment.body);
      if (ending.kind === "reply" && ending.tag.task === "smoke") reply ??= { comment, tag: ending.tag };
    }
    return { readAt, working, reply };
  };

  let state = await read();
  while (!state.reply && seconds(labelAt, state.readAt) <= REPLY_WITHIN_S) {
    await wait();
    state = await read();
  }
  const { reply } = state;

  report.timings.working = workingAt === undefined ? undefined : seconds(labelAt, workingAt);
  check(
    `Working comment within ${String(WORKING_WITHIN_S)} s of the label`,
    report.timings.working !== undefined && report.timings.working <= WORKING_WITHIN_S,
    report.timings.working === undefined ? "none came" : undefined,
  );
  report.timings.reply = reply ? seconds(labelAt, reply.comment.createdAt) : undefined;
  check(
    "Reply within 3 minutes of the label",
    report.timings.reply !== undefined && report.timings.reply <= REPLY_WITHIN_S,
    reply ? undefined : "none came",
  );

  // The smoke run, by its run-name: the one that replied, or else the first since the label.
  const runs = (await asf.gh.runsSince(asf.repo, "smoke.yml", labelAt)).filter((run) =>
    run.title.startsWith(`smoke · ${describeSubject(subject)} · `),
  );
  const runId = reply ? ownerRunId(reply.tag.run) : runs.at(-1)?.id;
  const run = runs.find((r) => r.id === runId);
  let smoke = run ? await asf.gh.workflowRun(asf.repo, run.id) : undefined;
  if (smoke) report.timings.runStart = seconds(labelAt, smoke.startedAt);

  if (!reply) {
    check("No working comment left after the reply", undefined, "no reply");
    check("No Redis error in the smoke run's log", undefined, "no reply");
    return;
  }
  const replyAt = reply.comment.createdAt;

  while (state.working.length && seconds(replyAt, state.readAt) <= CLEANUP_GRACE_S) {
    await wait();
    state = await read();
  }
  check(
    "No working comment left after the reply",
    !state.working.length,
    state.working.length
      ? `left after ${String(CLEANUP_GRACE_S)} s: ${state.working.map((c) => String(c.id)).join(", ")}`
      : undefined,
  );

  if (!run || !smoke) {
    check("No Redis error in the smoke run's log", false, `no smoke run ${reply.tag.run} by its run-name`);
    return;
  }
  while (smoke.status !== "completed" && seconds(replyAt, smoke.readAt) <= RUN_DONE_WITHIN_S) {
    await wait();
    smoke = await asf.gh.workflowRun(asf.repo, run.id);
  }
  if (smoke.status !== "completed") {
    check("No Redis error in the smoke run's log", false, `run ${String(run.id)} didn't complete`);
    return;
  }
  const errors = (await asf.gh.runLog(asf.repo, run.id)).split("\n").filter((line) => REDIS_ERROR.test(line));
  check(
    "No Redis error in the smoke run's log",
    !errors.length,
    errors.length ? errors.map((line) => `\`${line.trim()}\``).join("<br>") : undefined,
  );
}

/** The report as Markdown, for the job's summary. */
export function summary(report: CanaryReport, subject: SubjectRef = CANARY_SUBJECT): string {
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
