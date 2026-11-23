// The live test: the test account plays whole conversations with the factory on asf-demo, as a
// person would, on one throwaway ticket, and checks their shape: which task replied, how many
// times and where, the labels and when they changed, and the times by GitHub's clock. It never
// judges what a reply says. Whatever happens, it closes what it opened: the ticket, the factory's
// PRs for it with their branches, and the retro tickets that link them. It also reads each run's
// agent log, for a permission the agent was refused: such a run can still reply as if it worked.
import { logArtifact } from "./artifacts.ts";
import { addCheck, cell, errorLines, pause, resultCell, seconds, type Checked } from "./checks.ts";
import {
  subjectOf,
  type CommentEntry,
  type GitHub,
  type IssueRef,
  type LabelEvent,
  type Pull,
} from "./github.ts";
import { INPUT_PENDING } from "./labels.ts";
import { readTag, WAITS_LINE } from "./reply.ts";
import { RETRO_BRANCH } from "./retro.ts";
import { permissionDenials } from "./run-log.ts";
import { describeSubject, type TargetRepo } from "./subject.ts";
import { unzip } from "./zip.ts";

/** The label on each pass's ticket, which the live test makes when the repo lacks it. */
export const LIVE_TEST_LABEL = "live-test";

/** What the test account says: structure is checked, so any words that start the right task do. */
const SAYS = {
  title: "A note about the live test",
  body: "Something in the docs about the live test would be nice. Not sure what it should say, or where.",
  go: "Your recommendations are fine. Looks good, go.",
  waiting: ["Keep it to a few lines.", "And say that it runs weekly."],
  thread: "Why this way?",
};

/** How soon a working comment follows the event that started its run, in s by GitHub's clock. */
const WORKING_WITHIN_S = 10;
/**
 * How soon each task replies after the event that started it, in s by GitHub's clock. Live, they
 * take 20 to 80 s: the limits leave room for a slow runner.
 */
const REPLY_WITHIN_S = {
  triage: 180,
  plan: 240,
  go: 240,
  implement: 300,
  review: 180,
  "comment-response": 180,
  retro: 300,
};
/** How long after the last reply the runs' ends may take to delete their working comments. */
const CLEANUP_GRACE_S = 60;
/** How long the ticket's timeline may take to show a label the test account added. */
const LABEL_WITHIN_S = 30;
/**
 * The wait between two reads. A read is six calls on the test account's token, which GitHub allows
 * 5,000 an hour; a working comment lives 20 s or more, so a read every 5 s sees it.
 */
const POLL_MS = 5000;

export type LiveTestOptions = {
  /** The test account's client: it acts as a person, and reads. */
  gh: GitHub;
  /**
   * The workflow's client, with its GITHUB_TOKEN: it makes the label and deletes the PRs'
   * branches, which a Triage role can't, and downloads the runs' agent logs.
   */
  workflow: GitHub;
  /** The test account's login. */
  login: string;
  /** asf-demo, where the test account opens its ticket. */
  repo: TargetRepo;
  /** The wait between two reads, in ms; POLL_MS by default. */
  pollMs?: number;
  /** Stops the live test, as a cancelled job does; it still closes what it opened. */
  signal?: AbortSignal;
};

/** Where a post is: on the ticket, on the PR, a review's summary on the PR, or in a review thread. */
type Where = "ticket" | "pr" | "review" | "thread";

/** A comment, review or review comment. `inReplyTo` names its thread's first comment. */
type Post = CommentEntry & { where: Where; inReplyTo?: number; reviewId?: number };

/** A reply of the factory's: a post that ends with a reply tag. */
type Reply = { post: Post; task: string | null; run: string };

/** A working comment of the factory's, as first seen; `waits` once WAITS_LINE was in it. */
type Working = Post & { task: string | null; waits: boolean };

type LabelChange = LabelEvent & { on: "ticket" | "pr" };

/** One read of the conversation, and GitHub's clock when it answered. */
type View = { posts: Post[]; labels: LabelChange[]; readAt: string };

/** Something the test account did, by GitHub's clock: answers are counted between two of these. */
type Action = { what: string; where: Where; at: string };

/** A row of the conversation's shape: who did what, where, and when after the ticket opened. */
export type Row = { at: string; who: string; what: string; where: string };

export type LiveReport = Checked & {
  ticket?: number;
  pr?: number;
  /** The conversation, in order. */
  shape: Row[];
};

/** The ticket or PR, and when it opened. */
type Opened = IssueRef & { url: string; openedAt: string };

type Pass = {
  options: LiveTestOptions;
  report: LiveReport;
  ticket?: Opened;
  pr?: Opened;
  /** Every working comment seen, by where and ID: the runs' ends delete them. */
  working: Map<string, Working>;
  actions: Action[];
  view: View;
  /** Checks made once the conversation is over, or stopped. */
  atEnd: (() => void)[];
};

/** Ends the conversation early: a check failed that the rest of it needs. */
class Halt extends Error {}

/** Runs one pass; what it opened is closed again whatever happens. */
export async function liveTest(options: LiveTestOptions): Promise<LiveReport> {
  const report: LiveReport = { checks: [], errors: [], shape: [] };
  const pass: Pass = {
    options,
    report,
    working: new Map(),
    actions: [],
    view: { posts: [], labels: [], readAt: "" },
    atEnd: [],
  };
  let halted = false;
  try {
    await conversation(pass);
  } catch (error) {
    halted = true;
    if (!(error instanceof Halt)) report.errors.push(error);
  }
  try {
    if (pass.ticket) {
      if (!halted) {
        await leftovers(pass);
        await agentLogs(pass);
      }
      for (const atEnd of pass.atEnd) atEnd();
      duplicates(pass);
      report.shape = shape(pass);
    }
  } catch (error) {
    report.errors.push(error);
  }
  await tidyUp(pass);
  return report;
}

/** The four scenarios, one after the other on one ticket. */
async function conversation(pass: Pass): Promise<void> {
  const { gh, workflow, repo } = pass.options;
  await workflow.ensureLabel(repo, LIVE_TEST_LABEL, "ededed", "A live test's throwaway ticket.");
  const opened = await gh.openTicket(repo, { title: SAYS.title, body: SAYS.body, labels: [LIVE_TEST_LABEL] });
  const ticket = { repo, number: opened.number, url: opened.url, openedAt: opened.createdAt };
  pass.ticket = ticket;
  pass.report.ticket = ticket.number;
  act(pass, "opened the ticket", "ticket", opened.createdAt);

  const implementAt = await talk(pass, ticket);
  const building = await commentWhileBuilding(pass, ticket, implementAt);
  const { implemented, pr } = await implementation(pass, ticket, implementAt);
  await waited(pass, building, implemented);
  const review = await reviewed(pass, pr);
  await thread(pass, pr, review);
  await retro(pass, pr);
}

/**
 * Scenario 1, up to the hand-off: triage, plan, and the go that starts implement. Returns when
 * agent:implement was added.
 */
async function talk(pass: Pass, ticket: Opened): Promise<string> {
  const { gh, login } = pass.options;
  await gh.addLabel(ticket, "agent");
  const agentAt = await waitFor(
    pass,
    (view) => labeled(view, "ticket", "agent", ticket.openedAt, login),
    ticket.openedAt,
    LABEL_WITHIN_S,
  );
  if (!agentAt) throw new Error(`${describeSubject(subjectOf(ticket))}'s timeline doesn't show agent added.`);
  act(pass, "added agent", "ticket", agentAt);

  await answer(pass, {
    name: "Triage",
    tasks: ["triage"],
    from: { what: "agent", at: agentAt },
    within: REPLY_WITHIN_S.triage,
  });
  const planAt = await labelBy(
    pass,
    "Triage adds agent:plan",
    "agent:plan",
    { what: "agent", at: agentAt },
    REPLY_WITHIN_S.triage,
  );
  await answer(pass, {
    name: "Plan",
    tasks: ["plan"],
    from: { what: "agent:plan", at: planAt },
    within: REPLY_WITHIN_S.plan,
  });

  const go = await gh.addComment(ticket, SAYS.go);
  act(pass, "said go", "ticket", go.createdAt);
  // Plan hands off on a go while agent:plan is on; a comment response does once it's off.
  await answer(pass, {
    name: "The go's answer",
    tasks: ["plan", "comment-response"],
    from: { what: "the go", at: go.createdAt },
    within: REPLY_WITHIN_S.go,
  });
  return labelBy(
    pass,
    "agent:implement added after the go",
    "agent:implement",
    { what: "the go", at: go.createdAt },
    REPLY_WITHIN_S.go,
  );
}

/** Implement's working comment, and the comments the test account posted under it. */
type Building = { working: Working; comments: CommentEntry[] };

/**
 * Scenario 2's start: two comments while implement works, once its working comment is there and
 * before its reply. Undefined when its reply came first.
 */
async function commentWhileBuilding(
  pass: Pass,
  ticket: Opened,
  implementAt: string,
): Promise<Building | undefined> {
  const { gh } = pass.options;
  const working = await waitFor(
    pass,
    () =>
      firstWorking(pass, ["implement"], implementAt) ??
      (replies(pass.view).some((r) => r.task === "implement") ? null : undefined),
    implementAt,
    REPLY_WITHIN_S.implement,
  );
  if (!working) return undefined;
  const comments: CommentEntry[] = [];
  for (const text of SAYS.waiting) {
    const comment = await gh.addComment(ticket, text);
    comments.push(comment);
    act(pass, "commented while implement works", "ticket", comment.createdAt);
  }
  return { working, comments };
}

/** Scenario 1's build: implement's reply is the PR line alone. Returns it and the PR. */
async function implementation(
  pass: Pass,
  ticket: Opened,
  implementAt: string,
): Promise<{ implemented: Reply; pr: Opened }> {
  const { gh, repo } = pass.options;
  const implemented = await answer(pass, {
    name: "Implement",
    tasks: ["implement"],
    from: { what: "agent:implement", at: implementAt },
    within: REPLY_WITHIN_S.implement,
  });
  const line = readTag(implemented.post.body).text.trim();
  const opened = /^I opened #(\d+)\.$/.exec(line);
  addCheck(
    pass.report,
    'Implement\'s reply is "I opened #N." alone',
    opened !== null,
    opened ? undefined : cell(line),
  );

  // The PR is read from here on, so the review's working comment is seen while it lives.
  let pull: Pull | undefined;
  if (opened) pull = await gh.pull({ repo, number: Number(opened[1]) });
  pull ??= (await gh.pullsFrom(repo, `agent/${String(ticket.number)}`)).find((p) => p.open);
  if (!pull) {
    addCheck(pass.report, `A PR from agent/${String(ticket.number)}`, false, "none");
    throw new Halt();
  }
  const pr = { repo, number: pull.number, url: pull.url, openedAt: pull.createdAt };
  pass.pr = pr;
  pass.report.pr = pr.number;
  pass.view = await read(pass);
  return { implemented, pr };
}

/**
 * Scenario 2's end: the comments waited for implement, no comment response ran beside it, and one
 * answers both after its reply.
 */
async function waited(pass: Pass, building: Building | undefined, implemented: Reply): Promise<void> {
  const first = building?.comments[0];
  if (!building || !first) {
    addCheck(
      pass.report,
      "Comments wait for implement",
      false,
      "no working comment of implement was seen to comment under",
    );
    return;
  }
  const implementedAt = implemented.post.createdAt;
  const pendingAt = labeled(pass.view, "ticket", INPUT_PENDING, first.createdAt);
  const inTime = pendingAt !== undefined && !after(pendingAt, implementedAt);
  addCheck(
    pass.report,
    `${INPUT_PENDING} while the comments wait`,
    inTime,
    inTime ? undefined : pendingAt ? "only after implement's reply" : "never added",
    pendingAt === undefined ? undefined : seconds(first.createdAt, pendingAt),
  );
  const waits = pass.working.get(key(building.working))?.waits ?? false;
  addCheck(
    pass.report,
    `Implement's working comment says "${WAITS_LINE}"`,
    waits,
    waits ? undefined : "never seen",
  );
  const beside = replies(pass.view).filter(
    (r) =>
      r.task === "comment-response" &&
      r.post.where === "ticket" &&
      between(r.post.createdAt, building.working.createdAt, implementedAt),
  );
  addCheck(
    pass.report,
    "No comment response beside implement",
    !beside.length,
    beside.length ? `${String(beside.length)} replied while implement worked` : undefined,
  );
  await answer(pass, {
    name: "The waiting comments' comment response",
    tasks: ["comment-response"],
    from: { what: "implement's reply", at: implementedAt },
    // The run's end takes agent:input-pending off, then sends the input on.
    working: (view) => {
      const at = unlabeled(view, "ticket", INPUT_PENDING, implementedAt);
      return at ? { what: `${INPUT_PENDING} off`, at } : undefined;
    },
    within: REPLY_WITHIN_S["comment-response"],
  });
  pass.atEnd.push(() => {
    const answers = replies(pass.view).filter(
      (r) =>
        r.task === "comment-response" && r.post.where === "ticket" && after(r.post.createdAt, implementedAt),
    );
    addCheck(
      pass.report,
      "One comment response answers both waiting comments",
      answers.length === 1,
      answers.length === 1 ? undefined : `${String(answers.length)} replies`,
    );
  });
}

/** The end of scenario 1: the review on the PR. Returns its reply. */
async function reviewed(pass: Pass, pr: Opened): Promise<Reply> {
  return answer(pass, {
    name: "Review",
    tasks: ["review"],
    from: { what: "the PR", at: pr.openedAt },
    // agent:review starts the review: by the PR's events once it's there, which can be after the
    // PR opened.
    startedBy: (view) => {
      const at = labeled(view, "pr", "agent:review", pr.openedAt);
      return at ? { what: "agent:review on the PR", at } : undefined;
    },
    within: REPLY_WITHIN_S.review,
    where: ["pr", "review"],
  });
}

/** Scenario 3: a reply in a review thread gets its answer in that thread. */
async function thread(pass: Pass, pr: Opened, review: Reply): Promise<void> {
  const { gh, login } = pass.options;
  const name = "The thread's answer is in the thread";
  const inline = pass.view.posts.find(
    (p) =>
      p.where === "thread" &&
      p.author !== login &&
      p.inReplyTo === undefined &&
      (review.post.where !== "review" || p.reviewId === review.post.id),
  );
  if (!inline) {
    addCheck(pass.report, name, undefined, "the review left no inline comment");
    return;
  }
  const reply = await gh.replyInThread(pr, inline.id, SAYS.thread);
  act(pass, "replied in a review thread", "thread", reply.createdAt);
  const answered = await answer(pass, {
    name: "The thread's comment response",
    tasks: ["comment-response"],
    from: { what: "the reply in the thread", at: reply.createdAt },
    within: REPLY_WITHIN_S["comment-response"],
    where: ["pr", "review", "thread"],
  });
  const inThread = answered.post.where === "thread" && answered.post.inReplyTo === inline.id;
  addCheck(pass.report, name, inThread, inThread ? undefined : `on the ${place(answered.post.where)}`);
  pass.atEnd.push(() => {
    const onPr = replies(pass.view).filter(
      (r) => r.run === answered.run && (r.post.where === "pr" || r.post.where === "review"),
    );
    addCheck(
      pass.report,
      "No reply on the PR itself from the thread's run",
      !onPr.length,
      onPr.length ? `${String(onPr.length)} there` : undefined,
    );
  });
}

/** Scenario 4: the PR closes unmerged, and the retro replies on it. */
async function retro(pass: Pass, pr: Opened): Promise<void> {
  const { gh, login, repo } = pass.options;
  await gh.closePull(pr);
  const closed = await gh.pull(pr);
  const closedAt = closed.closedAt ?? pass.view.readAt;
  act(pass, "closed the PR unmerged", "pr", closedAt);
  await answer(pass, {
    name: "Retro",
    tasks: ["retro"],
    from: { what: "the PR's close", at: closedAt },
    within: REPLY_WITHIN_S.retro,
    where: ["pr"],
  });
  const { tickets } = await retroWork(gh, repo, login, closed, closedAt);
  const unlabelled = tickets.filter((t) => !t.labels.includes("agent") || !t.labels.includes("retro"));
  const names = (list: { number: number }[]) => list.map((t) => `#${String(t.number)}`).join(", ");
  const filed = tickets.length ? `it filed ${String(tickets.length)}` : "it filed none";
  addCheck(
    pass.report,
    "The retro's tickets carry agent and retro",
    !unlabelled.length,
    unlabelled.length
      ? `${filed}; not on ${names(unlabelled)}`
      : tickets.length
        ? `${filed}: ${names(tickets)}`
        : filed,
  );
}

/** The last checks: no working comment left once the runs are over. */
async function leftovers(pass: Pass): Promise<void> {
  const last = replies(pass.view).at(-1)?.post.createdAt;
  const left = (view: View) =>
    view.posts.filter((p) => isFactory(pass, p) && readTag(p.body).kind === "working");
  if (left(pass.view).length && last) {
    await waitFor(pass, (view) => (left(view).length ? undefined : true), last, CLEANUP_GRACE_S);
  }
  const still = left(pass.view);
  addCheck(
    pass.report,
    "No working comment left",
    !still.length,
    still.length
      ? `left after ${String(CLEANUP_GRACE_S)} s: ${still.map((p) => `${task(p) ?? "?"} on the ${place(p.where)}`).join(", ")}`
      : undefined,
  );
}

/**
 * No agent was refused a permission: the log of each run that replied, which its end uploads
 * before it deletes the run's working comment, has no denial in it.
 */
async function agentLogs(pass: Pass): Promise<void> {
  const { workflow, repo } = pass.options;
  const runs = new Map(replies(pass.view).map((r) => [r.run, r.task ?? "?"]));
  const found: string[] = [];
  for (const [run, task] of runs) {
    const zip = await workflow.downloadArtifact(`${repo.owner}/${repo.name}`, logArtifact(run));
    const denial = zip && unzip(zip).flatMap((file) => permissionDenials(file.data.toString("utf8")))[0];
    if (!zip) found.push(`${task}: no log`);
    else if (denial) found.push(`${task}: ${cell(denial)}`);
  }
  addCheck(
    pass.report,
    "No permission denial in the agents' logs",
    !found.length,
    found.length ? found.join("; ") : `${String(runs.size)} logs`,
  );
}

/** No task answers twice between two of the test account's actions. */
function duplicates(pass: Pass): void {
  const actions = [...pass.actions].sort(byTime((a) => a.at));
  const twice: string[] = [];
  actions.forEach((action, i) => {
    const until = actions[i + 1]?.at;
    const counts = new Map<string, number>();
    for (const r of replies(pass.view)) {
      if (after(action.at, r.post.createdAt) || (until !== undefined && !after(until, r.post.createdAt)))
        continue;
      const name = r.task ?? "?";
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const [name, n] of counts) {
      if (n > 1) twice.push(`${String(n)} ${name} replies after the test account ${action.what}`);
    }
  });
  addCheck(pass.report, "No duplicate answers", !twice.length, twice.length ? twice.join("; ") : undefined);
}

/**
 * Waits for a reply of one of `tasks` after `from`, and checks its working comment and its
 * reply's time. Without a reply in time, the conversation stops.
 */
async function answer(
  pass: Pass,
  {
    name,
    tasks,
    from,
    within,
    where = ["ticket"],
    working,
    startedBy,
  }: {
    name: string;
    tasks: string[];
    from: { what: string; at: string };
    within: number;
    where?: Where[];
    /** The event that started the run, when it isn't `from`: undefined when the view lacks it. */
    working?: (view: View) => { what: string; at: string } | undefined;
    /**
     * The event that started the run, for both checks, when the view has it; `from` still bounds
     * the replies looked for.
     */
    startedBy?: (view: View) => { what: string; at: string } | undefined;
  },
): Promise<Reply> {
  const reply = await waitFor(
    pass,
    (view) =>
      replies(view).find(
        (r) =>
          r.task !== null &&
          tasks.includes(r.task) &&
          where.includes(r.post.where) &&
          !after(from.at, r.post.createdAt),
      ),
    from.at,
    within,
  );
  const begun = startedBy?.(pass.view) ?? from;
  const start = working?.(pass.view) ?? begun;
  const workingComment = firstWorking(pass, tasks, start.at);
  const workingS = workingComment && seconds(start.at, workingComment.createdAt);
  addCheck(
    pass.report,
    `${name}: working comment within ${String(WORKING_WITHIN_S)} s of ${start.what}`,
    workingS !== undefined && workingS <= WORKING_WITHIN_S,
    workingComment ? undefined : "none came",
    workingS,
  );
  const replyS = reply && seconds(begun.at, reply.post.createdAt);
  addCheck(
    pass.report,
    `${name}: reply within ${minutes(within)} of ${begun.what}`,
    replyS !== undefined && replyS <= within,
    reply ? undefined : "none came",
    replyS,
  );
  if (!reply) throw new Halt();
  return reply;
}

/** Waits for `label` added by the factory after `from`, and checks it came in time. */
async function labelBy(
  pass: Pass,
  name: string,
  label: string,
  from: { what: string; at: string },
  within: number,
): Promise<string> {
  const { login } = pass.options;
  const at = await waitFor(
    pass,
    (view) => labeled(view, "ticket", label, from.at, undefined, login),
    from.at,
    within,
  );
  addCheck(
    pass.report,
    name,
    at !== undefined,
    at ? undefined : `not within ${minutes(within)} of ${from.what}`,
    at === undefined ? undefined : seconds(from.at, at),
  );
  if (!at) throw new Halt();
  return at;
}

/**
 * Reads until `found` returns something other than undefined, or until `within` s after `from` by
 * GitHub's clock; returns what it found.
 */
async function waitFor<T>(
  pass: Pass,
  found: (view: View) => T | undefined,
  from: string,
  within: number,
): Promise<T | undefined> {
  const { pollMs = POLL_MS, signal } = pass.options;
  for (;;) {
    pass.view = await read(pass);
    const value = found(pass.view);
    if (value !== undefined) return value;
    if (seconds(from, pass.view.readAt) > within) return undefined;
    await pause(pollMs, signal);
  }
}

/** Reads the ticket, and the PR once there is one; and remembers each working comment it sees. */
async function read(pass: Pass): Promise<View> {
  const { gh } = pass.options;
  const { ticket, pr } = pass;
  if (!ticket) throw new Error("No ticket to read.");
  const [comments, ticketLabels, onPr] = await Promise.all([
    gh.commentsSince(ticket, ticket.openedAt),
    gh.labelChanges(ticket),
    pr &&
      Promise.all([
        gh.commentsSince(pr, pr.openedAt),
        gh.reviews(pr),
        gh.reviewComments(pr),
        gh.labelChanges(pr),
      ]),
  ]);
  const posts: Post[] = comments.comments.map((c) => ({ ...c, where: "ticket" }));
  const labels: LabelChange[] = ticketLabels.map((c) => ({ ...c, on: "ticket" }));
  if (onPr) {
    const [prComments, reviews, reviewComments, prLabels] = onPr;
    posts.push(
      ...prComments.comments.map((c): Post => ({ ...c, where: "pr" })),
      ...reviews.map((r): Post => ({ ...r, where: "review" })),
      ...reviewComments.map((c): Post => ({ ...c, where: "thread" })),
    );
    labels.push(...prLabels.map((c): LabelChange => ({ ...c, on: "pr" })));
  }
  for (const post of posts) {
    const ending = readTag(post.body);
    if (ending.kind !== "working" || !isFactory(pass, post)) continue;
    const seen = pass.working.get(key(post));
    const waits = post.body.includes(WAITS_LINE);
    if (seen) seen.waits ||= waits;
    else pass.working.set(key(post), { ...post, task: ending.task, waits });
  }
  return { posts, labels, readAt: comments.readAt };
}

const key = (post: Post): string => `${post.where} ${String(post.id)}`;

/** Whether the factory wrote a post: one by another account than the test's, with a tag. */
const isFactory = (pass: Pass, post: Post): boolean =>
  post.author !== pass.options.login && readTag(post.body).kind !== "none";

const task = (post: Post): string | null => {
  const ending = readTag(post.body);
  return ending.kind === "reply" ? ending.tag.task : ending.kind === "working" ? ending.task : null;
};

/** The factory's replies in a view, oldest first. */
function replies(view: View): Reply[] {
  return view.posts
    .flatMap((post) => {
      const ending = readTag(post.body);
      return ending.kind === "reply" ? [{ post, task: ending.tag.task, run: ending.tag.run }] : [];
    })
    .sort(byTime((r) => r.post.createdAt));
}

/** The first working comment seen of one of `tasks`, posted at or after `from`. */
const firstWorking = (pass: Pass, tasks: string[], from: string): Working | undefined =>
  [...pass.working.values()]
    .filter((w) => w.task !== null && tasks.includes(w.task) && !after(from, w.createdAt))
    .sort(byTime((w) => w.createdAt))[0];

/** When `label` was first added at or after `from`, by `by` when given, or by anyone but `notBy`. */
function labeled(
  view: View,
  on: "ticket" | "pr",
  label: string,
  from: string,
  by?: string,
  notBy?: string,
): string | undefined {
  return view.labels.find(
    (c) =>
      c.on === on &&
      c.action === "labeled" &&
      c.label === label &&
      !after(from, c.createdAt) &&
      (by === undefined || c.actor === by) &&
      (notBy === undefined || c.actor !== notBy),
  )?.createdAt;
}

/** When `label` was first taken off at or after `from`. */
const unlabeled = (view: View, on: "ticket" | "pr", label: string, from: string): string | undefined =>
  view.labels.find(
    (c) => c.on === on && c.action === "unlabeled" && c.label === label && !after(from, c.createdAt),
  )?.createdAt;

/** Whether one of GitHub's times is later than another: its REST times and its Date header differ in form. */
const after = (a: string, b: string): boolean => Date.parse(a) > Date.parse(b);

const between = (at: string, from: string, to: string): boolean => !after(from, at) && !after(at, to);

/** Sorts by a time, oldest first. */
const byTime =
  <T>(at: (item: T) => string) =>
  (a: T, b: T): number =>
    Date.parse(at(a)) - Date.parse(at(b));

const minutes = (s: number): string => `${String(s / 60)} minutes`;

const place = (where: Where): string =>
  ({ ticket: "ticket", pr: "PR", review: "PR, in a review", thread: "PR, in a review thread" })[where];

function act(pass: Pass, what: string, where: Where, at: string): void {
  pass.actions.push({ what, where, at });
}

/**
 * What a PR's retro made: its retro PRs, from `agent/retro-<number>`, and its retro tickets:
 * tickets opened since `since` by another account than the test's that its reply names (the
 * target's tickets, which name the PR as #N), whose body has the PR's URL (the factory's), or that
 * a retro PR closes.
 */
async function retroWork(gh: GitHub, repo: TargetRepo, login: string, pr: Pull, since: string) {
  const ref = { repo, number: pr.number };
  const [pulls, comments, tickets] = await Promise.all([
    gh.pullsFrom(repo, `${RETRO_BRANCH}${String(pr.number)}`),
    gh.commentsSince(ref, pr.createdAt),
    gh.ticketsSince(repo, since),
  ]);
  const numbers = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => Number(m[1]));
  const named = new Set([
    ...comments.comments.flatMap((c) => {
      const ending = readTag(c.body);
      return c.author !== login && ending.kind === "reply" && ending.tag.task === "retro"
        ? numbers(ending.text, /#(\d+)\b/g)
        : [];
    }),
    ...pulls.flatMap((p) => numbers(p.body, /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #(\d+)\b/gi)),
  ]);
  return {
    pulls,
    tickets: tickets
      .filter((t) => t.author !== login && (t.body.includes(pr.url) || named.has(t.number)))
      .sort((a, b) => a.number - b.number),
  };
}

/**
 * Closes what the pass opened, most important first, as a cancelled job has about 10 s: the
 * ticket and the factory's PRs for it at once, then their branches, then their retro PRs and
 * retro tickets, as not planned. A PR's close starts its retro, so unless the run is cancelled it
 * waits for each retro's reply before it closes that retro's work: the tidy-up's own close, or a
 * retro that was late.
 */
async function tidyUp(pass: Pass): Promise<void> {
  const { gh, workflow, login, repo, signal } = pass.options;
  const { ticket, report } = pass;
  if (!ticket) return;
  const attempt = async <T>(step: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await step();
    } catch (error) {
      report.errors.push(error);
      return undefined;
    }
  };
  const all = (steps: (() => Promise<unknown>)[]) => Promise.all(steps.map(attempt));
  const ref = (number: number) => ({ repo, number });

  const pulls = (await attempt(() => gh.pullsFrom(repo, `agent/${String(ticket.number)}`))) ?? [];
  await all([
    () => gh.closeTicket(ticket, "not_planned"),
    ...pulls.filter((p) => p.open).map((p) => () => gh.closePull(ref(p.number))),
  ]);
  await all(pulls.map((p) => () => workflow.deleteBranch(repo, p.headRef)));
  for (const pull of pulls.filter((p) => !p.merged)) {
    if (!signal?.aborted) await attempt(() => retroDone(pass, pull));
  }
  await all(
    pulls.map((pull) => async () => {
      const work = await retroWork(gh, repo, login, pull, ticket.openedAt);
      await all([
        ...work.pulls.filter((p) => p.open).map((p) => () => gh.closePull(ref(p.number))),
        ...work.tickets.filter((t) => t.open).map((t) => () => gh.closeTicket(ref(t.number), "not_planned")),
      ]);
      await all(work.pulls.map((p) => () => workflow.deleteBranch(repo, p.headRef)));
    }),
  );
}

/**
 * Waits up to a retro's limit, from now, for the retro's reply on a closed PR, so its work is
 * there to close.
 */
async function retroDone(pass: Pass, pull: Pull): Promise<void> {
  const { gh, repo } = pass.options;
  const pr = { repo, number: pull.number, url: pull.url, openedAt: pull.createdAt };
  pass.pr = pr;
  const closedAt = (await gh.pull(pr)).closedAt ?? pr.openedAt;
  const now = pass.view.readAt && after(pass.view.readAt, closedAt) ? pass.view.readAt : closedAt;
  try {
    await waitFor(
      pass,
      (view) =>
        replies(view).find(
          (r) => r.task === "retro" && r.post.where === "pr" && !after(closedAt, r.post.createdAt),
        ),
      now,
      REPLY_WITHIN_S.retro,
    );
  } catch (error) {
    if (!(error instanceof Error && error.name === "AbortError")) throw error;
  }
}

/** The conversation, in order: the test account's actions, the factory's replies, working comments and labels. */
function shape(pass: Pass): Row[] {
  const { ticket, pr } = pass;
  const on = (where: Where | "ticket" | "pr") =>
    where === "ticket"
      ? `#${String(ticket?.number)}`
      : `#${String(pr?.number)}${where === "review" ? " review" : where === "thread" ? " thread" : ""}`;
  const { login } = pass.options;
  const rows: Row[] = [
    ...pass.actions.map((a) => ({ at: a.at, who: login, what: a.what, where: on(a.where) })),
    ...replies(pass.view).map((r) => ({
      at: r.post.createdAt,
      who: r.post.author,
      what: `reply, task=${r.task ?? "?"}`,
      where: on(r.post.where),
    })),
    ...[...pass.working.values()].map((w) => ({
      at: w.createdAt,
      who: w.author,
      what: `working comment, task=${w.task ?? "?"}`,
      where: on(w.where),
    })),
    ...pass.view.labels
      .filter((c) => c.actor !== login)
      .map((c) => ({
        at: c.createdAt,
        who: c.actor,
        what: `${c.action === "labeled" ? "added" : "took off"} ${c.label}`,
        where: on(c.on),
      })),
  ];
  return rows.sort(byTime((row) => row.at));
}

/** The report as Markdown, for the job's summary. */
export function summary(report: LiveReport, repo: TargetRepo): string {
  const where =
    report.ticket === undefined
      ? `${repo.owner}/${repo.name}`
      : describeSubject(subjectOf({ repo, number: report.ticket }));
  const time = (s: number | undefined) => (s === undefined ? "" : `${String(Math.round(s))} s`);
  const lines = [
    `## Live test on ${where}`,
    "",
    "| Check | By GitHub's clock | Result |",
    "| --- | --- | --- |",
    ...report.checks.map((check) => `| ${check.name} | ${time(check.seconds)} | ${resultCell(check)} |`),
  ];
  const start = report.shape[0]?.at;
  if (report.shape.length && start) {
    lines.push(
      "",
      "### The conversation",
      "",
      "| After the ticket opened | Who | What | Where |",
      "| --- | --- | --- | --- |",
      ...report.shape.map(
        (row) => `| ${time(seconds(start, row.at))} | ${row.who} | ${row.what} | ${row.where} |`,
      ),
    );
  }
  lines.push(...errorLines(report));
  return `${lines.join("\n")}\n`;
}
