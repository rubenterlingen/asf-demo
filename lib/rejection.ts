// The router's checks of a trigger, and of a pending mark (lib/pending.ts), before it looks at the
// subject: whether the factory ignores the trigger, and what a mark's claims are worth. A mark is a
// pointer, not authority (F2): anyone who may push can write one, so what it says, who caused it,
// and a hand-off's task and instruction, is read back from the tracker, and a claim that doesn't
// hold there deletes the mark.
import type { GitHub } from "./github.ts";
import { NEEDS_HUMAN } from "./labels.ts";
import type { PendingMark } from "./pending.ts";
import { handledBefore, readTag } from "./reply.ts";
import type { Step } from "./runs.ts";
import { describeSubject, isWipBranch, repoPath } from "./subject.ts";
import { isFactoryPr, isTask } from "./tasks.ts";
import type { SubjectView, TicketTracker } from "./tracker.ts";
import { isInputTrigger, parseTrigger, type Trigger } from "./trigger.ts";

export const isPush = (trigger: Trigger): boolean =>
  trigger.event === "pull_request" && trigger.action === "synchronize";

/**
 * What a mark asks, as far as the tracker bears it out: `trigger`, the trigger whose source entry
 * is there, by the actor it names; `handOff`, a hand-off the App's own comment holds. With neither,
 * the mark only points at its subject: its state, and nothing the mark says, asks for work.
 * `unverified` says which claim didn't hold.
 */
export type Verified = { trigger?: Trigger; handOff?: Step } | { unverified: string };

/** Checks what `mark` claims against `view`, its subject as the tracker shows it. */
export async function verifyMark(
  mark: PendingMark,
  view: SubjectView,
  tracker: TicketTracker,
  gh: GitHub,
): Promise<Verified> {
  const where = describeSubject(mark.subject);
  if (mark.handOff !== undefined) {
    const reply = view.replies.find((r) => r.commentId === mark.handOff);
    const ending = reply ? readTag(reply.body) : undefined;
    if (ending?.kind !== "handoff" || ending.taken || !isTask(ending.task))
      return {
        unverified: `comment ${String(mark.handOff)} on ${where} is no hand-off of the App's waiting there.`,
      };
    // A hand-off from before the subject's last run ended was answered by that run or is stale.
    const ended = Math.max(
      -Infinity,
      ...view.replies.filter((r) => readTag(r.body).kind === "reply").map((r) => Date.parse(r.createdAt)),
    );
    if (reply && Date.parse(reply.createdAt) < ended)
      return {
        unverified: `the hand-off ${String(mark.handOff)} on ${where} is older than its last run's end.`,
      };
    return {
      handOff: { task: ending.task, subject: mark.subject, ...(ending.note ? { note: ending.note } : {}) },
    };
  }
  if (!mark.trigger) return {};
  let trigger: Trigger;
  try {
    trigger = parseTrigger(mark.trigger);
  } catch (error) {
    return { unverified: `its trigger doesn't read: ${String(error)}` };
  }
  if (trigger.subject.key !== mark.subject.key)
    return { unverified: `its trigger is about another subject.` };
  const wrong = await sourceDiffers(trigger, view, tracker, gh);
  if (wrong === undefined) return { trigger };
  // A push names no entry to read its pusher from: it points at the PR, whose state asks for its review.
  return wrong === null ? {} : { unverified: wrong };
}

/**
 * Why `trigger`'s source entry on the subject doesn't bear it out, or undefined when it does; null
 * when the trigger names no entry the tracker keeps, as a push.
 */
async function sourceDiffers(
  trigger: Trigger,
  view: SubjectView,
  tracker: TicketTracker,
  gh: GitHub,
): Promise<string | undefined | null> {
  const where = describeSubject(trigger.subject);
  const { actor } = trigger;
  // An entry the factory has answered is old input: a mark that points at it asks for nothing (the
  // conversation's own rule, lib/reply.ts handledBefore), so it can't lift needs-human.
  const since = handledBefore(view) ?? -Infinity;
  if (trigger.commentId !== null) {
    const id = String(trigger.commentId);
    // The snapshot holds the input of those who may direct, and only theirs.
    const inputs =
      trigger.event === "pull_request_review_comment" ? view.snapshot.reviewComments : view.snapshot.comments;
    const input = inputs.find((i) => i.id === id);
    if (!input) return `comment ${id} on ${where} is no input of someone who may direct.`;
    const entry = view.conversation.find((e) => e.url === input.url);
    if (entry && Date.parse(entry.createdAt) < since) return `comment ${id} on ${where} is answered already.`;
    return entry === undefined || entry.author === actor
      ? undefined
      : `comment ${id} on ${where} is ${entry.author}'s, not ${actor}'s.`;
  }
  if (trigger.event === "pull_request_review")
    return view.conversation.some(
      (e) =>
        e.kind === "review" &&
        !e.byApp &&
        e.mayDirect &&
        e.author === actor &&
        Date.parse(e.createdAt) >= since,
    )
      ? undefined
      : `${where} has no unanswered review of ${actor}'s, who may direct.`;
  if (trigger.action === "labeled") {
    const changes = /^\d+$/.test(trigger.subject.key)
      ? await gh.labelChanges({ repo: trigger.subject.repo, number: Number(trigger.subject.key) })
      : (await tracker.readHistory(trigger.subject)).labelHistory.map((c) => ({
          ...c,
          action: c.action === "added" ? "labeled" : "unlabeled",
        }));
    const login = (name: string) => name.replace(/\[bot\]$/, "");
    return changes.some(
      (c) => c.action === "labeled" && c.label === trigger.label && login(c.actor) === login(actor),
    )
      ? undefined
      : `${actor} never added ${trigger.label ?? "the label"} to ${where}.`;
  }
  if (trigger.action === "closed") return view.open ? `${where} isn't closed.` : undefined;
  if (trigger.action === "opened")
    return view.conversation.find((e) => e.kind.endsWith("body"))?.author === actor
      ? undefined
      : `${actor} didn't open ${where}.`;
  if (trigger.action === "edited")
    return view.snapshot.subject.humanEdit ? undefined : `${where}'s last edit isn't a director's.`;
  return null;
}

/** Why the factory ignores the trigger, or undefined when it looks at the subject. */
export async function rejection(
  trigger: Trigger,
  view: SubjectView,
  tracker: TicketTracker,
  appLogin: string,
): Promise<string | undefined> {
  const where = describeSubject(trigger.subject);
  if (view.fromFork) return `Ignored: ${where} is a PR from a fork.`;
  // A stopped task's work, set aside: it is its ticket's run's to pick up, never a PR's own work.
  if (view.kind === "pr" && isWipBranch(view.headRef)) return `Ignored: ${where} is from a -wip branch.`;
  const fromApp = trigger.actor === appLogin;
  // Any closed PR, factory PR or not, whoever closed it; a label on it is a director's.
  if (!view.open) {
    if (view.kind === "pr" && trigger.action === "labeled" && !fromApp) {
      if (!(await tracker.mayDirect(trigger.subject, trigger.actor)))
        return `Ignored: ${trigger.actor} doesn't direct the factory on ${repoPath(trigger.subject.repo)}.`;
    }
    return undefined;
  }
  const input = isInputTrigger(trigger);
  // A person's PR without `agent` gets nothing, unless its input mentions the factory.
  if (
    !isFactorySubject(view, appLogin) &&
    !(input && !fromApp && view.kind === "pr" && mentions(view, appLogin))
  ) {
    return `Ignored: ${where} isn't a factory ticket or PR.`;
  }
  if (input && fromApp) return `Ignored: the App's own ${trigger.event} on ${where}.`;
  if (!fromApp && !(await tracker.mayDirect(trigger.subject, trigger.actor))) {
    return `Ignored: ${trigger.actor} doesn't direct the factory on ${repoPath(trigger.subject.repo)}.`;
  }
  // A human's edit to the App's own comment isn't input: the App's words stay the App's.
  if (input && trigger.action === "edited" && trigger.commentId !== null) {
    const inputs =
      trigger.event === "pull_request_review_comment" ? view.snapshot.reviewComments : view.snapshot.comments;
    if (!inputs.some((i) => i.id === String(trigger.commentId))) {
      return `Ignored: comment ${String(trigger.commentId)} on ${where} isn't human input.`;
    }
  }
  if (fromApp && !input && view.labels.includes(NEEDS_HUMAN)) {
    return `Ignored: ${where} waits for a human (${NEEDS_HUMAN}).`;
  }
  return undefined;
}

/** A ticket with an `agent` or `agent:` label; a PR with `agent`, or the factory's own (lib/tasks.ts isFactoryPr). */
export const isFactorySubject = (view: SubjectView, appLogin: string): boolean =>
  view.kind === "ticket"
    ? view.labels.some((label) => label === "agent" || label.startsWith("agent:"))
    : view.labels.includes("agent") || isFactoryPr(view, appLogin);

/**
 * Whether human input no reply has handled yet mentions the factory, as `@<the App's slug>`: on a
 * person's PR without `agent`, that is how they ask it in.
 */
function mentions(view: SubjectView, appLogin: string): boolean {
  const slug = appLogin.replace(/\[bot\]$/, "");
  const mention = new RegExp(`(^|[^\\w-])@${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
  const since = handledBefore(view) ?? -Infinity;
  return view.conversation.some(
    (entry) =>
      !entry.byApp &&
      entry.mayDirect &&
      !entry.kind.endsWith("body") &&
      Date.parse(entry.createdAt) >= since &&
      mention.test(entry.body),
  );
}
