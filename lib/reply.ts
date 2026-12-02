// A reply's hidden tag, written once and never edited: the run that posted the reply, when that
// run started, a mark when the reply handled no input, the run's task, and its tries. The tags in
// the App's replies are the factory's memory of a subject.

/**
 * Why a reply leaves the task's input unhandled: the run failed, timed out or was cancelled by
 * hand; triage, a task the factory no longer has, handed the input on to the task that answered it; or the
 * task answers no input, as review. A reply without a mark handled the input its task saw.
 */
const MARKS = ["failed", "handoff", "answers-no-input"] as const;
export type Mark = (typeof MARKS)[number];

/**
 * One of the App's comments, reviews or review comments; `commentId` for a comment or a review
 * comment, and `thread` for a review comment: its review thread, by the thread's first comment.
 * Only a body that ends with a tag is a run's reply: a review's body is, its inline findings
 * aren't, and an answer in a thread is.
 */
export type Reply = { body: string; createdAt: string; commentId?: number; thread?: number };

/** The App's replies on a subject, as one read returned them. */
export type History = { replies: Reply[] };

/**
 * A run's tag, as written: `run` names the run and its attempt; `task` is null in a tag from before
 * tags named it; `tries` counts the quiet tries before this run, and the run itself.
 */
export type Tag = { run: string; startedAt: string; mark: Mark | null; task: string | null; tries: number };

/** The hidden line that ends each of a run's replies. A run stopped by new input posts no reply at all. */
export const replyTag = ({ run, startedAt, mark, task, tries }: Tag): string =>
  `<!-- factory-reply ${run} ${startedAt}${mark ? ` ${mark}` : ""}${task ? ` task=${task}` : ""}${tries > 1 ? ` tries=${String(tries)}` : ""} -->`;

/**
 * The hidden line that ends a run's note that it stopped to wait for a human: it isn't a reply.
 * `notes` is what the run left for its next step, as a failed try's checklist keeps it: what plans
 * beside its last task left for after it (carry_on). The run that starts plan for them (Q300)
 * takes them off the note.
 */
export const pauseTag = (notes?: string): string =>
  `<!-- factory-paused${notes ? ` notes=${encodeURIComponent(notes)}` : ""} -->`;

/**
 * The App's comment that holds a hand-off to another subject (F2): its task and instruction, which
 * the hand-off's pending mark points at by the comment's ID. Only the App writes it, so the router
 * trusts it where it wouldn't trust a mark; the run that takes the hand-off marks it `taken`.
 */
export const handOffBody = (task: string, note?: string, taken = false): string =>
  `${handOffText(task, note)}\n\n<!-- factory-handoff task=${task}${note ? ` note=${encodeURIComponent(note)}` : ""}${taken ? " taken" : ""} -->`;

/** A hand-off's comment as people see it. */
const handOffText = (task: string, note?: string): string =>
  `A hand-off asks for ${task} here${note ? `, with this instruction:\n\n> ${note.replaceAll("\n", "\n> ")}` : "."}`;

/**
 * A step of a run's checklist, as its working comment's tag keeps it: a task, on a subject by its
 * key, and how it ended when that wasn't by finishing: stopped by a person, or failed. `note` says
 * who stopped it and why; the tag doesn't keep it.
 */
export type ChecklistStep = { task: string; key: string; end?: "stopped" | "failed"; note?: string };

/**
 * A run's checklist: its steps so far, of which the first `done` are over. The step at `done`, when
 * there is one, is the one at work, or the one a retry starts at. `heard` has a line per entry a
 * person wrote while a task worked, with what the run made of it; the tag doesn't keep them.
 * `notes` is what a failed try leaves for the step at `done`: its own note, what plans beside it
 * left for after it (carry_on), and an instruction a redirect gave; the retry hands them to it.
 */
export type Checklist = { steps: ChecklistStep[]; done: number; heard?: string[]; notes?: string };

/**
 * The hidden line that ends a working comment, naming the run that owns it (its ID), the task at
 * work, and the run's checklist: it isn't a reply. A retry takes its failed try's comment over,
 * and starts at the checklist's first step that isn't done. A tag from before checklists has none.
 */
export const workingTag = (run: string, task?: string, checklist?: Checklist, tries = 1): string => {
  const steps = checklist?.steps
    .map((step) => `${step.task}@${step.key}${step.end ? `!${step.end}` : ""}`)
    .join(",");
  const notes = steps && checklist?.notes ? ` notes=${encodeURIComponent(checklist.notes)}` : "";
  return `<!-- factory-working ${run}${task ? ` task=${task}` : ""}${steps ? ` steps=${steps} done=${String(checklist?.done ?? 0)}` : ""}${notes}${tries > 1 ? ` try=${String(tries)}` : ""} -->`;
};

/**
 * Each step of a checklist as a line, by `name`: ✓ done, ⏹ stopped, ✗ failed, in bold while at
 * work; then a line per entry the run heard.
 */
export function checklistLines(
  checklist: Checklist,
  name: (step: ChecklistStep) => string,
  working = true,
): string {
  const steps = checklist.steps.map((step, i) => {
    if (step.end === "stopped") return `- ⏹ ${name(step)}${step.note ? `: ${step.note}` : ""}`;
    if (step.end === "failed") return `- ✗ ${name(step)}`;
    if (i < checklist.done) return `- ✓ ${name(step)}`;
    return i === checklist.done && working ? `- [ ] **${name(step)}**` : `- [ ] ${name(step)}`;
  });
  const heard = checklist.heard?.length ? `\n\n${checklist.heard.map((line) => `- ${line}`).join("\n")}` : "";
  return `${steps.join("\n")}${heard}`;
}

/**
 * A working comment's body: what the factory is doing (lib/tasks.ts workingText), the run's
 * checklist when it has one, and the tag naming the run that owns it, its task and its checklist.
 */
export const workingBody = (
  text: string,
  run: string,
  {
    task,
    checklist,
    name,
    tries,
  }: { task: string; checklist?: Checklist; name?: (step: ChecklistStep) => string; tries?: number },
): string => {
  const list = checklist?.steps.length ? `\n\n${checklistLines(checklist, name ?? ((s) => s.task))}` : "";
  return `${text}${list}\n\n${workingTag(run, task, checklist, tries)}`;
};

/** Only the line at the very end of a body is its tag: one quoted or pasted above it isn't. */
const TAIL = new RegExp(
  String.raw`\s*<!-- factory-(?:reply (\S+) (\S+)(?: (${MARKS.join("|")}))?(?: task=(\S+))?(?: tries=(\d+))?|(paused)(?: notes=(\S+))?|working (\S+)(?: task=(\S+))?(?: steps=(\S+) done=(\d+)(?: notes=(\S+))?)?(?: try=(\d+))?|handoff task=(\S+)(?: note=(\S+))?( taken)?) -->\s*$`,
);

/** What ends a body, and `text`, the rest of it. */
export type Ending = { text: string } & (
  | { kind: "reply"; tag: Tag }
  | { kind: "pause"; notes?: string }
  | { kind: "working"; run: string; task: string | null; checklist?: Checklist; tries: number }
  | { kind: "handoff"; task: string; note?: string; taken: boolean }
  | { kind: "none" }
);

/** A checklist as a working comment's tag writes it. */
function parseChecklist(steps: string, done: string, notes: string | undefined): Checklist {
  return {
    ...(notes ? { notes: decodeURIComponent(notes) } : {}),
    steps: steps.split(",").map((step) => {
      const [task = "", at = ""] = step.split("@");
      const [key = "", end] = at.split("!");
      return { task, key, ...(end === "stopped" || end === "failed" ? { end } : {}) };
    }),
    done: Number(done),
  };
}

/** Reads the tag that ends a body: a run's reply tag, the pause's, a working comment's, a hand-off's, or none. */
export function readTag(body: string): Ending {
  const match = TAIL.exec(body);
  if (!match) return { text: body, kind: "none" };
  const [
    all,
    run = "",
    startedAt = "",
    mark,
    task,
    tries,
    pause,
    pauseNotes,
    working,
    workingTask,
    steps,
    done,
    notes,
    workingTry,
    handOffTask,
    handOffNote,
    handOffTaken,
  ] = match;
  const text = body.slice(0, body.length - all.length);
  if (handOffTask)
    return {
      text,
      kind: "handoff",
      task: handOffTask,
      taken: Boolean(handOffTaken),
      ...(handOffNote ? { note: decodeURIComponent(handOffNote) } : {}),
    };
  if (pause) return { text, kind: "pause", ...(pauseNotes ? { notes: decodeURIComponent(pauseNotes) } : {}) };
  if (working) {
    return {
      text,
      kind: "working",
      run: working,
      task: workingTask ?? null,
      tries: Number(workingTry ?? 1),
      ...(steps && done ? { checklist: parseChecklist(steps, done, notes) } : {}),
    };
  }
  const tag = {
    run,
    startedAt,
    mark: MARKS.find((m) => m === mark) ?? null,
    task: task ?? null,
    tries: Number(tries ?? 1),
  };
  return { text, kind: "reply", tag };
}

/** A run's reply as the factory counts it: `startedAt` in ms, never later than the reply. */
type CountedReply = { run: string; startedAt: number; mark: Mark | null; tries: number };

/**
 * The tags at the end of the App's replies. A run starts before it replies, and GitHub's clock
 * says when the reply was made, so a start time later than that is capped there: a wrong tag
 * can't hide input that comes after its reply.
 */
function tagsIn({ replies }: History): CountedReply[] {
  return replies.flatMap(({ body, createdAt }) => {
    const ending = readTag(body);
    if (ending.kind !== "reply") return [];
    const { run, startedAt, mark, tries } = ending.tag;
    const ms = Date.parse(startedAt);
    return Number.isNaN(ms) ? [] : [{ run, startedAt: Math.min(ms, Date.parse(createdAt)), mark, tries }];
  });
}

/** Whether a run of `task` has replied on the subject without failing. */
export const hasDone = ({ replies }: History, task: string): boolean =>
  replies.some((reply) => {
    const ending = readTag(reply.body);
    return ending.kind === "reply" && ending.tag.task === task && ending.tag.mark !== "failed";
  });

/**
 * A working comment: its ID, the run and the task its tag names (null in a tag from before tags
 * named it), the run's checklist when it has one, and when it was posted; `thread` for an old one in
 * a review thread, by the thread's first comment.
 */
export type WorkingComment = {
  commentId: number;
  run: string;
  task: string | null;
  checklist?: Checklist;
  /** The try the comment's work is: the pending retry's, when a failed try left it. */
  tries: number;
  createdAt: string;
  thread?: number;
};

/** The App's working comments, on the subject and in its review threads. */
export const workingComments = ({ replies }: History): WorkingComment[] =>
  replies.flatMap(({ body, commentId, createdAt, thread }) => {
    const ending = readTag(body);
    return ending.kind === "working" && commentId !== undefined
      ? [
          {
            commentId,
            run: ending.run,
            task: ending.task,
            tries: ending.tries,
            ...(ending.checklist ? { checklist: ending.checklist } : {}),
            createdAt,
            ...(thread === undefined ? {} : { thread }),
          },
        ]
      : [];
  });

/** A note a run left as it stopped to wait for a human, with what it left for its next step. */
export type PausedNote = { commentId: number; text: string; notes: string };

/** The newest note of a run that stopped to wait for a human, while it keeps notes (`pauseTag`). */
export function pausedNote({ replies }: History): PausedNote | undefined {
  return replies
    .flatMap(({ body, commentId, createdAt }) => {
      const ending = readTag(body);
      return ending.kind === "pause" && ending.notes && commentId !== undefined
        ? [{ commentId, text: ending.text, notes: ending.notes, createdAt }]
        : [];
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(({ commentId, text, notes }) => ({ commentId, text, notes }))
    .at(-1);
}

/**
 * The cutoff for handled input, in ms: input last changed before it is handled. It is the start of
 * the latest run whose replies carry no mark. A ticket from before the tags, with no tag at all, has the App's
 * newest comment as its cutoff, other than a pause or a working comment; without one, or with only
 * marked runs, nothing is handled.
 */
export function handledBefore(history: History): number | undefined {
  const tags = tagsIn(history);
  const unhandled = new Set(tags.filter((tag) => tag.mark).map((tag) => tag.run));
  const starts = tags.filter((tag) => !unhandled.has(tag.run)).map((tag) => tag.startedAt);
  if (!tags.length) {
    const legacy = history.replies.filter((reply) => readTag(reply.body).kind === "none");
    starts.push(...legacy.map((reply) => Date.parse(reply.createdAt)));
  }
  return starts.length ? Math.max(...starts) : undefined;
}
