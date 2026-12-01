// Listening while a task works (Q215): the runner, not the agent, reads the run's subject every
// 30 s, and on a ticket its PRs too, with conditional requests where the tracker takes them. Only
// the entries of people who may direct the factory count: the snapshot holds nothing else (not
// the factory's own comments, nor the edits to its working comment, nor reactions or labels).
// Each new entry gets 👀 once, through its tracker, and goes to `hear`, which sorts it
// (lib/runner.ts). Host-agnostic: the trackers do the reads and the reactions.
import type { ConversationEntry } from "./conversation.ts";
import { items, type Item } from "./input.ts";
import { describeSubject, type Kind, type SubjectRef } from "./subject.ts";
import type { PollTags, SubjectView, TicketTracker } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";

/** How often a working run reads its subjects, in ms. */
export const POLL_MS = 30_000;

/** A subject a run listens to, with its kind, which says what its tracker reads. */
export type Watched = { ref: SubjectRef; kind: Kind };

/**
 * Hears one new entry, as the runner sorts it; false when the task at work is over for it, and
 * the listening stops.
 */
export type Hear = (subject: Watched, entry: ConversationEntry) => Promise<boolean>;

/** A subject's entries, by Item key, each with the time it was last changed. */
type Known = Map<string, string>;

/**
 * What a run heard so far, across its tasks: the entries it knows on each subject, those it showed
 * 👀 on, and each subject's tags for its next conditional read.
 */
export class Listener {
  private readonly known = new Map<string, Known>();
  private readonly reacted = new Set<string>();
  private readonly tags = new Map<string, PollTags>();
  /** When the run first read a subject, by its tracker's clock: what changed before then is no poll's business. */
  private since: string | undefined;

  /**
   * Takes in a read a task starts from: the task answers what's new in it itself, so it isn't
   * heard, but it gets its 👀. A subject's first read is what was there before the run listened.
   */
  async absorb(tracker: TicketTracker, subject: SubjectRef, view: SubjectView): Promise<void> {
    await this.fresh(tracker, subject, view);
  }

  /** Reads each of `subjects` the run hasn't read yet, before a task starts: what's there then isn't new. */
  async prime(subjects: Watched[], trackers: Trackers): Promise<void> {
    for (const { ref } of subjects) {
      if (this.known.has(describeSubject(ref))) continue;
      const tracker = trackers.of(ref);
      try {
        await this.fresh(tracker, ref, await tracker.read(ref));
      } catch (error) {
        console.error(`Reading ${describeSubject(ref)} failed:`, error);
      }
    }
  }

  /**
   * Polls `subjects` every `intervalMs` until `stop`, and hears each new entry, one at a time,
   * oldest first. `stop` waits for the entry being heard, so its verdict isn't lost.
   */
  watch(options: { subjects: Watched[]; trackers: Trackers; intervalMs: number; hear: Hear }): {
    stop: () => Promise<void>;
  } {
    const { subjects, trackers, intervalMs, hear } = options;
    // An object, as `stop` changes it while a poll awaits.
    const state = { over: false };
    const stopped = () => state.over;
    let round: Promise<void> = Promise.resolve();
    const poll = async () => {
      for (const subject of subjects) {
        if (stopped()) return;
        const tracker = trackers.of(subject.ref);
        const id = describeSubject(subject.ref);
        try {
          const probe = await tracker.changed(subject.ref, {
            kind: subject.kind,
            since: this.since ?? new Date(0).toISOString(),
            tags: this.tags.get(id) ?? {},
          });
          this.tags.set(id, probe.tags);
          if (!probe.changed) continue;
          for (const entry of await this.fresh(tracker, subject.ref, await tracker.read(subject.ref))) {
            if (stopped() || !(await hear(subject, entry))) {
              state.over = true;
              return;
            }
          }
        } catch (error) {
          console.error(`Polling ${id} failed:`, error);
        }
      }
    };
    const timer = setInterval(() => {
      round = round.then(poll);
    }, intervalMs);
    timer.unref();
    return {
      stop: async () => {
        state.over = true;
        clearInterval(timer);
        await round;
      },
    };
  }

  /**
   * The entries of `view` the run hasn't heard: new comments, reviews and review comments, and a new
   * edit of the body; each gets 👀 once. An edited comment isn't new: the next task reads it.
   */
  private async fresh(
    tracker: TicketTracker,
    subject: SubjectRef,
    view: SubjectView,
  ): Promise<ConversationEntry[]> {
    const id = describeSubject(subject);
    this.since ??= view.readAt;
    const first = !this.known.has(id);
    const known: Known = this.known.get(id) ?? new Map<string, string>();
    this.known.set(id, known);
    const heard: ConversationEntry[] = [];
    const sorted = items(view.snapshot).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    for (const item of sorted) {
      const before = known.get(item.key);
      known.set(item.key, item.updatedAt);
      if (first || before === item.updatedAt || (before !== undefined && item.kind !== "body")) continue;
      const entry = view.conversation.find((e) => e.url === item.url);
      if (!entry) continue;
      await this.react(tracker, subject, item);
      heard.push(entry);
    }
    return heard;
  }

  private async react(tracker: TicketTracker, subject: SubjectRef, item: Item): Promise<void> {
    const key = `${describeSubject(subject)} ${item.key}`;
    if (this.reacted.has(key)) return;
    this.reacted.add(key);
    try {
      await tracker.seen(subject, { kind: item.kind, ...(item.id ? { id: item.id } : {}) });
    } catch (error) {
      console.error("Reacting to an entry failed:", error);
    }
  }
}
