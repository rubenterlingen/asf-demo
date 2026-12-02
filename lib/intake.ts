// Intake (Q320): the light job outside the queue that takes each trigger in. It drops a trigger
// that starts nothing, as the App's own, a visitor's, or a label the factory sets itself, and
// writes a pending mark for the rest in the queue the trigger names (lib/pending.ts), before the
// run that waits there follows. It reads no subject's state, routes nothing and checks nothing
// out: seconds. A run the factory started itself has no trigger: whatever started it wrote its
// mark.
import { NEEDS_HUMAN, WORKING } from "./labels.ts";
import type { NewMark, PendingMark, PendingMarks } from "./pending.ts";
import { describeSubject, repoPath } from "./subject.ts";
import type { Trackers } from "./trackers.ts";
import { triggerJson, type Trigger } from "./trigger.ts";

export type IntakeContext = {
  trackers: Trackers;
  appLogin: string;
  marks: PendingMarks;
  /** The queue the caller named, which the run waits in. */
  queue: string;
};

/** The labels only the factory sets: a person's adding one asks for nothing. */
const FACTORY_LABELS = [WORKING, NEEDS_HUMAN];

/**
 * What intake did: its line, and the mark it wrote, if any; `run` says whether the run follows.
 * `failed` is a mark it couldn't write: the run follows on the trigger itself then, and intake
 * fails, so the job shows it (F4).
 */
export type Taken = { line: string; run: boolean; mark?: PendingMark; failed?: unknown };

export async function intake(trigger: Trigger | undefined, ctx: IntakeContext): Promise<Taken> {
  if (!trigger || trigger.event === "resume")
    return { line: "The factory's own run: its mark is written.", run: true };
  const where = describeSubject(trigger.subject);
  const why = await dropped(trigger, ctx);
  if (why) return { line: `Ignored: ${why}`, run: false };
  const mark: NewMark = {
    queue: ctx.queue,
    subject: trigger.subject,
    try: 1,
    ...(triggerJson(trigger) ? { trigger: triggerJson(trigger) } : {}),
  };
  let written: PendingMark;
  try {
    written = await ctx.marks.write(mark);
  } catch (error) {
    return {
      line: `Writing the pending mark failed for ${trigger.event} ${trigger.action ?? ""} on ${where}: the run follows on the trigger itself, which is lost if GitHub replaces it while it waits.`,
      run: true,
      failed: error,
    };
  }
  return {
    line: `Marked ${trigger.event} ${trigger.action ?? ""} on ${where} as pending in ${ctx.queue}.`,
    run: true,
    mark: written,
  };
}

/** Why a trigger starts nothing, or undefined when it may. */
async function dropped(trigger: Trigger, ctx: IntakeContext): Promise<string | undefined> {
  const where = describeSubject(trigger.subject);
  if (trigger.actor === ctx.appLogin || trigger.actor.endsWith("[bot]"))
    return `${trigger.actor}'s own ${trigger.event} on ${where}.`;
  if (trigger.action === "labeled" && trigger.label && FACTORY_LABELS.includes(trigger.label))
    return `${trigger.label} is the factory's own label, on ${where}.`;
  // A PR's close is anyone's who may close it: its retro asks no director.
  if (trigger.event === "pull_request" && trigger.action === "closed") return undefined;
  const tracker = ctx.trackers.of(trigger.subject);
  if (!(await tracker.mayDirect(trigger.subject, trigger.actor)))
    return `${trigger.actor} doesn't direct the factory on ${repoPath(trigger.subject.repo)}.`;
  return undefined;
}
