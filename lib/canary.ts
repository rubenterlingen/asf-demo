// The canary: proves the factory works end to end with real GitHub, Vercel, Redis and Vercel
// Sandbox. It adds agent:smoke to asf-demo's ticket #44 as the App, so GitHub sends its own signed
// webhook to the receiver, which starts a smoke run on the sandbox route; it times what follows by
// GitHub's clock, reads the run's log in Redis, and then leaves #44 as it found it: no label, and
// none of the run's comments.
import { addCheck as check, cell, errorLines, pause, resultCell, seconds, type Checked } from "./checks.ts";
import { subjectOf, type CommentEntry, type GitHub, type IssueRef } from "./github.ts";
import type { Redis } from "./lock.ts";
import { readTag } from "./reply.ts";
import { ownerRunId } from "./runs.ts";
import { describeSubject } from "./subject.ts";
import { readRunLog } from "./tools/store.ts";

/** The canary's ticket in asf-demo: open, and with no label but the one the canary adds. */
export const CANARY_TICKET = 44;
export const SMOKE_LABEL = "agent:smoke";

/** The limits, in seconds by GitHub's clock. */
const WORKING_WITHIN_S = 10;
const REPLY_WITHIN_S = 180;
/** How long after the reply the run's end may take to delete its working comment. */
const CLEANUP_GRACE_S = 60;
/** How long after the reply the smoke run's end may take to log how it went. */
const RUN_DONE_WITHIN_S = 180;
/**
 * How far the router's clock, which names a run on the sandbox route by its start in ms, may be
 * behind GitHub's: a run named earlier than this before the label is an older one.
 */
const CLOCKS_MS = 60_000;
/** How many reads the label may take to show in the ticket's timeline. */
const LABEL_READS = 10;
/** The wait between two reads. A smoke run's working comment lives 20 s or more: a read each second sees it. */
const POLL_MS = 1000;

export const CHECKS = {
  working: `Working comment within ${String(WORKING_WITHIN_S)} s of the label`,
  reply: `Reply within ${String(REPLY_WITHIN_S / 60)} minutes of the label`,
  cleanup: "No working comment left after the reply",
  end: "The smoke run's end logged no error",
} as const;

/** `errors` are what stopped the canary, or failed as it tidied #44. */
export type CanaryReport = Checked & {
  /** Seconds from the label, by GitHub's clock; the agent's start by the router's. Undefined for what never came. */
  timings: { working?: number; agentStart?: number; reply?: number };
};

export type CanaryOptions = {
  /** The App's client for asf-demo, which labels the ticket and reads and deletes its comments. */
  gh: GitHub;
  appLogin: string;
  /** Where the smoke run's log is. */
  redis: Redis;
  /** The canary's ticket. */
  subject: IssueRef;
  /** The wait between two reads, in ms; POLL_MS by default. */
  pollMs?: number;
  /** Stops the canary, as a cancelled job does; it still tidies #44. */
  signal?: AbortSignal;
};

export { passed } from "./checks.ts";

/** What the canary found on the ticket, for the tidy-up: the label's time and the smoke run's ID. */
type Found = { labelAt?: string; runId?: number };

/** Runs the canary once; #44 is tidied again whatever happens. */
export async function canary(options: CanaryOptions): Promise<CanaryReport> {
  const report: CanaryReport = { timings: {}, checks: [], errors: [] };
  const found: Found = {};
  try {
    found.labelAt = await addLabel(options);
    const replied = await waitForReply(options, found.labelAt, report, found);
    if (found.runId !== undefined) await readTimings(options, found.labelAt, found.runId, report);
    if (replied) await checkEnd(options, replied, report);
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

const waitFor = (options: CanaryOptions) => pause(options.pollMs ?? POLL_MS, options.signal);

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
    throw new Error(`${describeSubject(subjectOf(subject))}'s timeline doesn't show ${SMOKE_LABEL} added.`);
  }
  return labelAt;
}

/** The run a smoke run's reply or working comment names, when the label started it. */
function labelsRun(owner: string | undefined, labelAt: string): number | undefined {
  const id = owner === undefined ? undefined : ownerRunId(owner);
  return id !== undefined && id >= Date.parse(labelAt) - CLOCKS_MS ? id : undefined;
}

/** The run log's lines of the run, each as its time and its text. */
const logOf = async (redis: Redis, runId: number) =>
  (await readRunLog(redis, `${String(runId)}-1`)).map((line) => {
    const space = line.indexOf(" ");
    return { at: line.slice(0, space), text: line.slice(space + 1) };
  });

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
  const { gh, appLogin, subject } = options;
  let workingAt: string | undefined;
  let workingRun: number | undefined;
  const read = async () => {
    const { comments, readAt } = await gh.commentsSince(subject, labelAt);
    const own = comments.filter(
      (c) => c.author === appLogin && Date.parse(c.createdAt) >= Date.parse(labelAt),
    );
    const working = own.filter((c) => readTag(c.body).kind === "working");
    for (const c of working) {
      if (!workingAt || Date.parse(c.createdAt) < Date.parse(workingAt)) workingAt = c.createdAt;
      const ending = readTag(c.body);
      workingRun ??= ending.kind === "working" ? labelsRun(ending.run, labelAt) : undefined;
    }
    // Only the reply of a run the label started: an older run's can land in the window too.
    const reply = own
      .flatMap((comment) => {
        const ending = readTag(comment.body);
        const runId =
          ending.kind === "reply" && ending.tag.task === "smoke"
            ? labelsRun(ending.tag.run, labelAt)
            : undefined;
        return runId === undefined ? [] : [{ comment, runId }];
      })
      .at(0);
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

  // Without a reply, the run the label started is the one that claimed its working comment.
  found.runId = reply?.runId ?? workingRun;
  if (!reply) {
    check(report, CHECKS.cleanup, undefined, "no reply");
    check(report, CHECKS.end, undefined, "no reply");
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

/** When the run's agent started, by the router's clock, from the run's log. */
async function readTimings(options: CanaryOptions, labelAt: string, runId: number, report: CanaryReport) {
  try {
    const started = (await logOf(options.redis, runId)).find((line) => line.text.startsWith("agent started"));
    if (started) report.timings.agentStart = seconds(labelAt, started.at);
  } catch (error) {
    report.errors.push(error);
  }
}

/** Waits for the smoke run's end to log how it went, and checks that it went without an error. */
async function checkEnd(
  options: CanaryOptions,
  { runId, replyAt }: { runId: number; replyAt: string },
  report: CanaryReport,
): Promise<void> {
  const ended = async () =>
    (await logOf(options.redis, runId)).find((line) => /^end (ok|failed)/.test(line.text))?.text;
  let line: string | undefined;
  let readAt = replyAt;
  try {
    while ((line = await ended()) === undefined && seconds(replyAt, readAt) <= RUN_DONE_WITHIN_S) {
      await waitFor(options);
      readAt = (await options.gh.commentsSince(options.subject, replyAt)).readAt;
    }
  } catch (error) {
    check(report, CHECKS.end, false, `run ${String(runId)}'s log can't be read: ${cell(String(error))}`);
    return;
  }
  if (line === undefined) {
    const within = `${String(RUN_DONE_WITHIN_S / 60)} minutes`;
    check(report, CHECKS.end, false, `run ${String(runId)}'s end didn't log within ${within} of the reply`);
    return;
  }
  check(report, CHECKS.end, line === "end ok", line === "end ok" ? undefined : cell(line));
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

/** The report as Markdown, for the job's summary. */
export function summary(report: CanaryReport, subject: IssueRef): string {
  const time = (s: number | undefined) => (s === undefined ? "none" : `${String(Math.round(s))} s`);
  const lines = [
    `## Canary on ${describeSubject(subjectOf(subject))}`,
    "",
    "| From the label to | By GitHub's clock |",
    "| --- | --- |",
    `| the working comment | ${time(report.timings.working)} |`,
    `| the agent's start | ${time(report.timings.agentStart)} |`,
    `| the reply | ${time(report.timings.reply)} |`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...report.checks.map((check) => `| ${check.name} | ${resultCell(check)} |`),
    ...errorLines(report),
  ];
  return `${lines.join("\n")}\n`;
}
