// The router's side of the pending marks (lib/pending.ts): which of the queue's marks the run takes
// in, and, once the run's work is picked, what becomes of each. A mark is a pointer, not authority
// (F2): what it claims is read back from the tracker first (lib/rejection.ts verifyMark), and one
// whose claim doesn't hold is deleted, never acted on.
import { NEEDS_HUMAN } from "./labels.ts";
import type { Checklist, PendingMark } from "./pending.ts";
import { isPush, rejection, verifyMark } from "./rejection.ts";
import type { Routed, RouterContext } from "./router.ts";
import type { Step } from "./runs.ts";
import { describeSubject, isWipBranch, type SubjectRef } from "./subject.ts";
import { queueOf } from "./tasks.ts";
import type { SubjectView } from "./tracker.ts";
import { isInputTrigger } from "./trigger.ts";

/** What the queue's marks ask, per subject, once their claims are checked. */
export type Asks = {
  /**
   * Per subject key: whether a person's checked trigger is there, a hand-off's task, and the
   * checklist of a failed try's retry to carry on from.
   */
  bySubject: Map<string, { human: boolean; handOff?: Step; resume?: Checklist }>;
  /** The subjects of the marks, as read, which are queue members whatever their state, as a closed PR. */
  members: { subject: SubjectRef; view: SubjectView }[];
  accepted: PendingMark[];
  spent: PendingMark[];
  moves: { mark: PendingMark; queue: string }[];
};

/**
 * Checks each pending mark: one whose claim the tracker doesn't bear out, or whose trigger the
 * run's own checks reject, is spent; one whose subject waits in another queue moves there; and a
 * person's input or push lifts needs-human, as the trigger did when it came. The rest ask the run
 * for their subject's work: a mark of the factory's own asks only for what the subject's state
 * asks for.
 */
export async function admit(router: RouterContext): Promise<Asks | undefined> {
  if (!router.pending || !router.queue) return undefined;
  const asks: Asks = { bySubject: new Map(), members: [], accepted: [], spent: [], moves: [] };
  for (const mark of router.pending) {
    const where = describeSubject(mark.subject);
    const tracker = router.trackers.of(mark.subject);
    let member = asks.members.find((m) => m.subject.key === mark.subject.key);
    if (!member) {
      try {
        member = { subject: mark.subject, view: await tracker.read(mark.subject) };
      } catch (error) {
        // A subject that's gone asks for nothing; any other failure keeps the mark for a later run.
        if (!/doesn't exist|not found|\b404\b/i.test(String(error))) throw error;
        console.log(`Spent: the mark on ${where}, which is gone.`);
        asks.spent.push(mark);
        continue;
      }
      asks.members.push(member);
    }
    const { view } = member;
    const verified = await verifyMark(mark, view, tracker, router.gh);
    if ("unverified" in verified) {
      console.log(`Deleted the mark ${mark.id} on ${where}, which doesn't hold: ${verified.unverified}`);
      asks.spent.push(mark);
      continue;
    }
    const { trigger, handOff } = verified;
    const rejected = trigger
      ? await rejection(trigger, view, tracker, router.appLogin)
      : view.fromFork || (view.kind === "pr" && isWipBranch(view.headRef))
        ? `Ignored: ${where} is a PR from a fork or a -wip branch.`
        : undefined;
    if (rejected) {
      console.log(`Spent: the mark on ${where}. ${rejected}`);
      asks.spent.push(mark);
      continue;
    }
    const human =
      trigger !== undefined &&
      trigger.actor !== router.appLogin &&
      (isInputTrigger(trigger) || isPush(trigger));
    if (human && view.labels.includes(NEEDS_HUMAN)) {
      await tracker.removeLabel(mark.subject, NEEDS_HUMAN);
      view.labels = view.labels.filter((l) => l !== NEEDS_HUMAN);
    }
    const queue = queueOf(mark.subject, view, router.appLogin);
    if (queue !== router.queue) {
      asks.moves.push({ mark, queue });
      continue;
    }
    asks.accepted.push(mark);
    const ask = asks.bySubject.get(mark.subject.key) ?? { human: false };
    if (trigger) ask.human = true;
    if (handOff) ask.handOff = handOff;
    if (mark.checklist && mark.checklist.done < mark.checklist.steps.length) ask.resume = mark.checklist;
    asks.bySubject.set(mark.subject.key, ask);
  }
  return asks;
}

/**
 * What becomes of the admitted marks once the run's work is picked: the run's subject's are the
 * run's (`consumes`), those of the subjects whose work waits stay, and the rest ask for nothing.
 * A hand-off's mark whose task the run doesn't start stays for the run after it.
 */
export function withMarks(routed: Routed, asks: Asks): Routed {
  const pending = new Set((routed.pending ?? []).map((s) => s.key));
  const picked = routed.step ? routed.subject?.key : undefined;
  const consumes: PendingMark[] = [];
  const spent = [...asks.spent];
  for (const mark of asks.accepted) {
    const handOff = mark.handOff === undefined ? undefined : asks.bySubject.get(mark.subject.key)?.handOff;
    const handOffWaits =
      handOff !== undefined &&
      (routed.step?.task !== handOff.task || routed.step.subject.key !== mark.subject.key);
    if (mark.subject.key === picked && !handOffWaits) consumes.push(mark);
    else if (pending.has(mark.subject.key) || (mark.subject.key === picked && handOffWaits)) continue;
    else spent.push(mark);
  }
  // A hand-off that waits behind the run's own work keeps its subject in the queue's next run.
  const waiting = asks.accepted.filter(
    (m) => m.subject.key === picked && !consumes.includes(m) && !pending.has(m.subject.key),
  );
  const tries = consumes.map((m) => m.try);
  return {
    ...routed,
    ...(waiting.length && routed.subject ? { pending: [...(routed.pending ?? []), routed.subject] } : {}),
    ...(tries.length ? { try: Math.max(...tries) } : {}),
    ...(consumes.length ? { consumes } : {}),
    ...(spent.length ? { spent } : {}),
    ...(asks.moves.length ? { moves: asks.moves } : {}),
  };
}

/** The queue's members, and after them the marks' subjects the reads left out, as a closed PR. */
export function withAsked(
  members: { subject: SubjectRef; view: SubjectView }[],
  asks?: Asks,
): { subject: SubjectRef; view: SubjectView }[] {
  const asked = (asks?.members ?? []).filter(
    (m) => asks?.bySubject.has(m.subject.key) && !members.some((n) => n.subject.key === m.subject.key),
  );
  // A mark's read is the newer: it took needs-human off.
  const fresh = members.map((m) => asks?.members.find((n) => n.subject.key === m.subject.key) ?? m);
  return [...fresh, ...asked];
}
