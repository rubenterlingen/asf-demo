// Pending marks (Q319): one per trigger that asks a queue for work, written before any run of the
// queue routes it, and deleted only once that work is done or handed on as a new mark. GitHub keeps
// one run waiting per queue and cancels the one it replaces before it runs a step, so what a
// trigger asks for must outlive its run: the run that does the queue's work routes from its
// subjects' state and every mark in it (lib/router.ts), and a sweep starts a run for marks no run
// took (lib/sweep.ts). The core reads and writes them through `PendingMarks`; `refMarks` keeps them
// as git refs on the git host.
import type { GitHub } from "./github.ts";
import { parseRepo, repoPath, type SubjectRef, type TargetRepo } from "./subject.ts";

/** A step of a run's checklist: a task, on a subject by its key. */
export type ChecklistStep = { task: string; key: string };

/**
 * A run's checklist: its steps so far, of which the first `done` are over. The step at `done`, when
 * there is one, is the one at work, or the one a retry starts at. `notes` is what a failed try
 * leaves for the step at `done`: its own note, what plans beside it left for after it (carry_on),
 * and an instruction a redirect gave; the retry hands them to it.
 */
export type Checklist = { steps: ChecklistStep[]; done: number; notes?: string };

/**
 * One trigger's ask of a queue. A mark is a pointer, not authority (F2): anyone who may push can
 * write a ref, so the router checks what it points at on the tracker before it acts on it
 * (lib/rejection.ts verifyMark), and a mark it can't verify is deleted.
 */
export type PendingMark = {
  /** Unique in its queue: who wrote it, and when. */
  id: string;
  /** The queue it asks (lib/tasks.ts queueOf). */
  queue: string;
  subject: SubjectRef;
  /**
   * The trigger as JSON (lib/trigger.ts triggerJson), whose source entry the router reads back;
   * none for the factory's own, which asks for the subject's state and nothing more.
   */
  trigger?: string;
  /** Which try of the subject's run it asks for: a retry's, or 1. Tries count per subject. */
  try: number;
  /**
   * A hand-off's: the ID of the App's comment on the subject that holds its task and instruction
   * (lib/reply.ts handOffBody), which only the App can write.
   */
  handOff?: number;
  /**
   * A failed try's checklist, on the retry's mark: the retry carries on from its first step not
   * done, with the notes the failed try left.
   */
  checklist?: Checklist;
  /** When it was written, as an ISO time: the sweep starts a run for marks left too long. */
  createdAt: string;
};

/** What a writer gives: the store adds the id and the time. */
export type NewMark = Omit<PendingMark, "id" | "createdAt">;

/** Where a target repo's pending marks are kept. */
export type PendingMarks = {
  write: (mark: NewMark) => Promise<PendingMark>;
  /** The marks in `queue`, oldest first; with none, every queue's. */
  list: (queue?: string) => Promise<PendingMark[]>;
  /** Deletes a mark; one gone already is fine. */
  remove: (mark: PendingMark) => Promise<void>;
};

/**
 * A queue as one part of a ref name, readable and safe in a URL and in git: letters, digits and
 * `-` stay, and every other character is `_` and its two hex digits, as `agent/7` is `agent_2F7`.
 */
export const queueKey = (queue: string): string =>
  [...Buffer.from(queue, "utf8")]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z0-9-]/.test(char) ? char : `_${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");

/** The ref prefix of a queue's marks, or of all marks, under `refs/`. */
export const PENDING_REFS = "factory/pending";
const prefixOf = (queue?: string) =>
  queue === undefined ? `${PENDING_REFS}/` : `${PENDING_REFS}/${queueKey(queue)}/`;

/** The mark as the blob a ref points at holds it. */
type Stored = Omit<PendingMark, "id" | "subject"> & { repo: string; key: string };

/**
 * Pending marks as git refs in `repo` (Q319): `refs/factory/pending/<queue key>/<id>`, each
 * pointing at a blob of the mark as JSON. Creating one is a blob and a ref, listing a queue is one
 * matching-refs call and a read per mark, and deleting one deletes its ref. `writer` names who
 * writes, as the run's id and attempt, so ids are unique across runs.
 */
export function refMarks(gh: GitHub, repo: TargetRepo, writer: string): PendingMarks {
  let written = 0;
  return {
    write: async (mark) => {
      const createdAt = new Date().toISOString();
      const id = `${String(Date.now())}-${writer}-${String(++written)}`;
      const stored: Stored = {
        queue: mark.queue,
        repo: repoPath(mark.subject.repo),
        key: mark.subject.key,
        try: mark.try,
        ...(mark.trigger ? { trigger: mark.trigger } : {}),
        ...(mark.handOff === undefined ? {} : { handOff: mark.handOff }),
        ...(mark.checklist ? { checklist: mark.checklist } : {}),
        createdAt,
      };
      const sha = await gh.createBlob(repo, JSON.stringify(stored));
      await gh.createRef(repo, `refs/${prefixOf(mark.queue)}${id}`, sha);
      return { ...mark, id, createdAt };
    },
    list: async (queue) => {
      const refs = await gh.matchingRefs(repo, prefixOf(queue));
      const marks: PendingMark[] = [];
      for (const { ref, sha } of refs) {
        const id = ref.split("/").at(-1) ?? "";
        try {
          const stored = JSON.parse(await gh.readBlob(repo, sha)) as Stored;
          marks.push({
            id,
            queue: stored.queue,
            subject: { repo: parseRepo(stored.repo), key: stored.key },
            try: stored.try,
            ...(stored.trigger ? { trigger: stored.trigger } : {}),
            ...(typeof stored.handOff === "number" ? { handOff: stored.handOff } : {}),
            ...(isChecklist(stored.checklist) ? { checklist: stored.checklist } : {}),
            createdAt: stored.createdAt,
          });
        } catch (error) {
          console.error(`Reading the pending mark ${ref} failed:`, error);
        }
      }
      return marks.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },
    remove: async (mark) => {
      await gh.deleteRef(repo, `${prefixOf(mark.queue)}${mark.id}`);
    },
  };
}

/** Whether a stored value is a checklist: a mark anyone may write can hold anything. */
const isChecklist = (value: unknown): value is Checklist => {
  const list = value as Partial<Checklist> | undefined;
  return (
    typeof list?.done === "number" &&
    Array.isArray(list.steps) &&
    list.steps.every((s) => typeof s?.task === "string" && typeof s.key === "string") &&
    (list.notes === undefined || typeof list.notes === "string")
  );
};

/** The marks on `subject`, of those given. */
export const marksOn = (marks: readonly PendingMark[], subject: SubjectRef): PendingMark[] =>
  marks.filter((m) => m.subject.key === subject.key && repoPath(m.subject.repo) === repoPath(subject.repo));

/** Whether a mark has waited longer than `minutes` by `now`. */
export const olderThan = (mark: PendingMark, minutes: number, now = Date.now()): boolean =>
  now - Date.parse(mark.createdAt) > minutes * 60_000;
