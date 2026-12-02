// Listening while a task works (Q215): the runner, not the agent, reads the run's subject, and on a
// ticket its PRs too, with conditional requests where the tracker takes them, on a schedule of
// steps (Q287): every 5 s for 5 minutes, then 10 s for 5, then 30 s, with a clock that starts again
// at the run's start, at each input heard, and at each reply the factory posts. A subject whose
// tracker takes no conditional reads, as Jira, every 30 s; and every subject at 30 s while the rate limit
// runs low, or after it said to wait, until a probe shows it recovered; not at all while it says to
// wait (Q289). Only
// the entries of people who may direct the factory count: the snapshot holds nothing else (not
// the factory's own comments, nor reactions or labels).
// Each new entry gets 👀 once, through its tracker, and goes to `hear`, which hands it to a plan
// (lib/runner.ts). Host-agnostic: the trackers do the reads and the reactions.
import type { ConversationEntry } from "./conversation.ts";
import { items, type Item } from "./input.ts";
import { handledBefore } from "./reply.ts";
import { describeSubject, type Kind, type SubjectRef } from "./subject.ts";
import type { PollTags, SubjectView, TicketTracker } from "./tracker.ts";
import type { Trackers } from "./trackers.ts";

/** One step of the poll schedule: every `everyMs`, for `forMs` from the step's start; the last for good. */
export type PollStep = { everyMs: number; forMs?: number };

/** The poll schedule as FACTORY_POLL_STEPS writes it, by default. */
export const POLL_STEPS = "5s×5m,10s×5m,30s";

/** The slowest poll: a Jira subject's, and every subject's while the rate limit runs low. */
export const SLOW_MS = 30_000;

/** Below this share of its rate limit left, polling slows to SLOW_MS until it recovers. */
export const LOW_SHARE = 0.2;

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000 };

const duration = (text: string): number => {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text.trim());
  if (!match) throw new Error(`'${text}' isn't a duration such as 5s or 5m.`);
  return Number(match[1]) * (UNIT_MS[match[2] ?? "s"] ?? 1000);
};

/**
 * The poll schedule `text` writes, as "5s×5m,10s×5m,30s" (`x` for `×` too): steps of an interval and
 * how long it lasts, the last with no end. Throws on anything else.
 */
export function parsePollSteps(text: string): PollStep[] {
  const steps = text.split(",").map((part, at, all) => {
    const [every = "", lasts, extra] = part.split(/[×x]/);
    if (extra !== undefined) throw new Error(`'${part}' has more than one ×.`);
    const last = at === all.length - 1;
    if (last !== (lasts === undefined)) throw new Error(`Only the last step of '${text}' lasts for good.`);
    const everyMs = duration(every);
    if (everyMs <= 0) throw new Error(`'${part}' polls never.`);
    return lasts === undefined ? { everyMs } : { everyMs, forMs: duration(lasts) };
  });
  return steps;
}

/** The interval of `steps` at `elapsedMs` since the clock started. */
export function intervalAt(steps: readonly PollStep[], elapsedMs: number): number {
  let start = 0;
  for (const step of steps) {
    if (step.forMs === undefined || elapsedMs < start + step.forMs) return step.everyMs;
    start += step.forMs;
  }
  return steps.at(-1)?.everyMs ?? SLOW_MS;
}

/** A subject a run listens to, with its kind, which says what its tracker reads. */
export type Watched = { ref: SubjectRef; kind: Kind };

/** Hears one new entry, as the runner takes it; false when the listening is over. */
export type Hear = (subject: Watched, entry: ConversationEntry) => Promise<boolean>;

/** The shortest wait between two polls, in ms. */
const MIN_TICK_MS = 50;

/** A subject's entries, by Item key, each with the time it was last changed. */
type Known = Map<string, string>;

/** A new entry of a subject, with the item that says when it last changed. */
type Fresh = { entry: ConversationEntry; item: Item };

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
  private readonly steps: readonly PollStep[];
  /** When the schedule's clock last started: the run's start, an input heard, a reply posted. */
  private clock: number;
  /** When each subject is next due, by its id. */
  private readonly due = new Map<string, number>();
  /** Until when a tracker said to wait, after a rate limit. */
  private heldUntil = 0;
  /** Whether the rate limit's last share was low. */
  private low = false;

  constructor(steps: readonly PollStep[] = parsePollSteps(POLL_STEPS)) {
    this.steps = steps;
    this.clock = Date.now();
  }

  /** Starts the schedule's clock again, as at an input heard or a reply posted: every subject is due. */
  restart(): void {
    this.clock = Date.now();
    this.due.clear();
  }

  /** How long until a subject of `tracker` is polled again: `fixedMs` when given, as a test's. */
  private intervalOf(tracker: TicketTracker, fixedMs?: number): number {
    if (fixedMs) return fixedMs;
    if (!tracker.conditional || this.low) return SLOW_MS;
    return intervalAt(this.steps, Date.now() - this.clock);
  }

  /**
   * Takes in a read a task starts from: the task answers what's new in it itself, so it isn't
   * heard, but it gets its 👀. A subject's first read is what was there before the run listened:
   * what no reply has handled yet, the input that started the run, gets its 👀 there.
   */
  async absorb(tracker: TicketTracker, subject: SubjectRef, view: SubjectView): Promise<void> {
    const first = !this.known.has(describeSubject(subject));
    await this.take(tracker, subject, this.fresh(subject, view));
    if (first) await this.greet(tracker, subject, view);
  }

  /**
   * Reads each of `subjects` the run hasn't read yet, before a task starts: what's there then isn't
   * new, except what changed after `after`, which the first poll hears.
   */
  async prime(subjects: Watched[], trackers: Trackers, after?: string): Promise<void> {
    for (const { ref } of subjects) {
      if (this.known.has(describeSubject(ref))) continue;
      const tracker = trackers.of(ref);
      try {
        const view = await tracker.read(ref);
        await this.take(tracker, ref, this.fresh(ref, view, after));
        await this.greet(tracker, ref, view, after);
      } catch (error) {
        console.error(`Reading ${describeSubject(ref)} failed:`, error);
      }
    }
  }

  /**
   * Polls `subjects` on the schedule, or every `intervalMs` when given, until `stop`, and hears each
   * new entry, one at a time, oldest first; after each poll that went on to its end, `polled`.
   * `stop` waits for the entry being heard, so it isn't lost.
   */
  watch(options: {
    subjects: Watched[];
    trackers: Trackers;
    intervalMs?: number;
    hear: Hear;
    polled?: () => void;
  }): {
    stop: () => Promise<void>;
  } {
    const { subjects, trackers, intervalMs, hear, polled } = options;
    // An object, as `stop` changes it while a poll awaits.
    const state = { over: false };
    const stopped = () => state.over;
    let round: Promise<void> = Promise.resolve();
    const poll = async () => {
      for (const subject of subjects) {
        if (stopped()) return;
        const tracker = trackers.of(subject.ref);
        const id = describeSubject(subject.ref);
        const now = Date.now();
        if (now < this.heldUntil || now < (this.due.get(id) ?? 0)) continue;
        // Due again after its interval, whatever this poll comes to.
        this.due.set(id, now + this.intervalOf(tracker, intervalMs));
        try {
          const probe = await tracker.changed(subject.ref, {
            kind: subject.kind,
            since: this.since ?? new Date(0).toISOString(),
            tags: this.tags.get(id) ?? {},
          });
          if (probe.share !== undefined) {
            const low = probe.share < LOW_SHARE;
            if (low !== this.low)
              console.log(low ? "The rate limit runs low: polling every 30 s." : "The rate limit recovered.");
            this.low = low;
          }
          if (!probe.changed) {
            this.tags.set(id, probe.tags);
            continue;
          }
          const view = await tracker.read(subject.ref);
          // An entry is known once it is heard, so a stop leaves the rest of the poll for the next
          // task, and a read or a hear that throws leaves it for the next poll.
          for (const fresh of this.fresh(subject.ref, view)) {
            if (stopped()) return;
            await this.react(tracker, subject.ref, fresh.item);
            this.restart();
            const going = await hear(subject, fresh.entry);
            this.know(subject.ref, fresh.item);
            if (!going) {
              state.over = true;
              return;
            }
          }
          // Only now the conditional requests move on: after a failed poll, the same entries are still new.
          this.tags.set(id, probe.tags);
        } catch (error) {
          const wait = tracker.retryAfter(error);
          if (wait !== undefined) {
            this.heldUntil = Date.now() + wait;
            // Slow after the wait too, until a probe shows the limit recovered.
            this.low = true;
            console.log(
              `The tracker's rate limit: polling waits ${String(Math.ceil(wait / 1000))} s, as it said.`,
            );
          } else {
            console.error(`Polling ${id} failed:`, error);
          }
        }
      }
    };
    // The next poll when the first subject is due, never sooner than a tick.
    const next = (): number => {
      const now = Date.now();
      const dues = subjects.map((s) => this.due.get(describeSubject(s.ref)) ?? now);
      return Math.max(MIN_TICK_MS, Math.min(...dues, now + SLOW_MS) - now, this.heldUntil - now);
    };
    let timer: NodeJS.Timeout | undefined;
    const schedule = (ms: number) => {
      timer = setTimeout(() => {
        round = round
          .then(poll)
          .then(() => {
            if (!stopped()) polled?.();
          })
          .finally(() => {
            if (!stopped()) schedule(intervalMs ?? next());
          });
      }, ms);
      timer.unref();
    };
    // The first poll after an interval, as a task's first read is its own.
    schedule(intervalMs ?? intervalAt(this.steps, Date.now() - this.clock));
    return {
      stop: async () => {
        state.over = true;
        clearTimeout(timer);
        await round;
      },
    };
  }

  /**
   * The entries of `view` the run hasn't heard: new comments, reviews and review comments, and a new
   * edit of the body. An edited comment isn't new: the next task reads it. Nothing else of the
   * view counts as known yet; each new entry is known once `take` or `know` says so.
   */
  private fresh(subject: SubjectRef, view: SubjectView, after?: string): Fresh[] {
    const id = describeSubject(subject);
    this.since ??= view.readAt;
    const first = !this.known.has(id);
    const known: Known = this.known.get(id) ?? new Map<string, string>();
    this.known.set(id, known);
    const found: Fresh[] = [];
    const sorted = items(view.snapshot).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    for (const item of sorted) {
      const before = known.get(item.key);
      // On a first read, an entry changed after `after` stays unknown, for the first poll.
      if (first && after !== undefined && Date.parse(item.updatedAt) > Date.parse(after)) continue;
      if (first || before === item.updatedAt || (before !== undefined && item.kind !== "body")) {
        known.set(item.key, item.updatedAt);
        continue;
      }
      const entry = view.conversation.find((e) => e.url === item.url);
      if (!entry) {
        known.set(item.key, item.updatedAt);
        continue;
      }
      found.push({ entry, item });
    }
    return found;
  }

  /** Takes `fresh` entries as known without hearing them, with their 👀. */
  private async take(tracker: TicketTracker, subject: SubjectRef, fresh: Fresh[]): Promise<void> {
    for (const { item } of fresh) {
      await this.react(tracker, subject, item);
      this.know(subject, item);
    }
  }

  /**
   * Shows 👀 on the input of a subject's first read that no reply has handled, as the input that
   * started the run: `fresh` takes it as known, so no poll hears it. Once per entry, as any 👀; an
   * entry changed after `after` stays for the first poll, which reacts to it.
   */
  private async greet(
    tracker: TicketTracker,
    subject: SubjectRef,
    view: SubjectView,
    after?: string,
  ): Promise<void> {
    const handled = handledBefore(view);
    for (const item of items(view.snapshot)) {
      const changed = Date.parse(item.updatedAt);
      if (handled !== undefined && changed < handled) continue;
      if (after !== undefined && changed > Date.parse(after)) continue;
      await this.react(tracker, subject, item);
    }
  }

  private know(subject: SubjectRef, item: Item): void {
    this.known.get(describeSubject(subject))?.set(item.key, item.updatedAt);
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
