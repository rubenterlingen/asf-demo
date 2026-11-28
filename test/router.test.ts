// The router end to end: one event routed in process under its subject's lock, as the receiver and
// a run's end do, against the fake GitHub, whose Actions side starts the factory's real workflow files
// with their own run-name and concurrency, and the fake Redis. Task runs begin and end through the
// real base, as their jobs would, and their ends route their own input-pending and retries.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { lockKey } from "../lib/router.ts";
import { parseRepo } from "../lib/subject.ts";
import { TASKS, type TaskName } from "../lib/tasks.ts";
import type { Scenario } from "./support/fake-claude.ts";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { REPO, World, type Job } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** The runs the router started, as `<run-name> · <status>`, without their working comment. */
// A first try shows as the run-name had it before tries: only a retry names its try.
const started = () =>
  world.gh.workflowRuns.map(
    (run) => `${run.title.replace(/ · comment \d*$/, "").replace(/ · try 1$/, "")} · ${run.status}`,
  );

const ticket = (number = 7) => {
  const subject = world.gh.addSubject(number, "ticket");
  subject.labels.push("agent:implement");
  return subject;
};

/** Takes the router's latest run off the queue and runs its job's begin, as the runner would. */
async function begin(task: TaskName, number = 7, claude?: Scenario): Promise<Job> {
  const run = world.gh.workflowRuns.at(-1);
  assert.ok(run, "the router started no run");
  run.status = "in_progress";
  const job = world.job({
    number,
    task,
    interruptible: TASKS[task].interruptible,
    runId: String(run.id),
    try: Number(run.inputs.try ?? 1),
    workingComment: run.inputs["working-comment"],
    claude,
  });
  assert.equal((await job.begin()).code, 0);
  return job;
}

/** Runs a begun job to its end, and completes its run, as the runner does once the job is over. */
async function finish(job: Job): Promise<void> {
  await job.run();
  await job.end();
  const run = world.gh.workflowRuns.find((r) => String(r.id) === job.runId);
  if (run) run.status = "completed";
}

test("agent:implement on a ticket starts implement at the router's ref, with its working comment", async () => {
  ticket();

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  assert.equal(exit.code, 0, exit.output);
  assert.deepEqual(started(), [`implement · ${REPO}#7 · queued`]);
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  assert.equal(run.ref, "main");
  const working = world.gh.subject(7).comments.at(-1);
  assert.deepEqual(run.inputs, { repo: REPO, number: "7", try: "1", "working-comment": String(working?.id) });
  assert.deepEqual(world.gh.working(7), [`${String(run.id)} Building…`]);
  assert.match(exit.output, /Started implement on rubenterlingen\/portfolio#7/);
});

test("events that aren't for the factory end without a run", async () => {
  world.gh.roles.set("visitor", "read");
  ticket(1).state = "CLOSED";
  world.gh.addSubject(2, "ticket");
  world.gh.addSubject(3, "pr", "feature/x");
  ticket(4);
  ticket(5);
  ticket(6);
  world.gh.comment(6, "visitor", "Please do this.");

  const exits = [
    await world.route({ number: 1 }),
    await world.route({ number: 2 }),
    await world.route({ number: 3 }),
    await world.route({ number: 4, actor: BOT_LOGIN }),
    await world.route({ number: 5, event: "issues", action: "unlabeled", label: "agent:implement" }),
    await world.route({ number: 6, actor: "visitor" }),
  ];

  assert.deepEqual(
    exits.map((exit) => [exit.code, exit.output.trim()]),
    [
      [0, `Ignored: ${REPO}#1 is closed.`],
      [0, `Ignored: ${REPO}#2 isn't a factory ticket or PR.`],
      [0, `Ignored: ${REPO}#3 isn't a factory ticket or PR.`],
      [0, `Ignored: the App's own issue_comment on ${REPO}#4.`],
      [0, `Ignored: no route for issues unlabeled on ${REPO}#5.`],
      [0, `Ignored: visitor doesn't direct the factory on ${REPO}.`],
    ],
  );
  assert.deepEqual(started(), []);
});

test("human input starts a comment response", async () => {
  ticket();
  world.gh.comment(7, "ruben", "First thought.");
  const comment = world.gh.comment(7, "ruben", "Second thought.");

  const exit = await world.route({ number: 7, comment_id: comment.id });

  assert.equal(exit.code, 0, exit.output);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · queued`]);
});

test("a body edit and a PR review are input too", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  world.gh.editBody(8, "ruben");
  const review = world.gh.review(8, "ruben", "Rename it.");

  for (const event of [
    { event: "pull_request", action: "edited" },
    { event: "pull_request_review", action: "submitted", review_id: review.id },
  ]) {
    const exit = await world.route({ number: 8, ...event });
    assert.match(exit.output, /Started comment-response/);
  }
});

test("a deleted comment isn't input: it starts nothing and stops nothing", async () => {
  ticket();
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });
  await begin("comment-response");

  const exits = [
    await world.route({ number: 7, action: "deleted", comment_id: 1 }),
    await world.route({
      number: 7,
      event: "pull_request_review_comment",
      action: "deleted",
      comment_id: 2,
    }),
  ];

  for (const exit of exits) assert.match(exit.output, /Ignored: no route for .* deleted/);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · in_progress`]);
});

test("a run that replied still runs while Actions hasn't completed it, when it may reply again", async () => {
  ticket().labels.push("agent:smoke");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Two questions.").id });
  const job = await begin("comment-response");
  world.gh.comment(7, BOT_LOGIN, `One answer.\n\n<!-- factory-reply ${job.runId}-1 ${world.gh.now()} -->`);

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:smoke" });

  assert.match(exit.output, /Started smoke/);
  assert.equal(world.gh.workflowRuns[0]?.conclusion, "cancelled", "the comment response was still at work");
});

test("an active run past the latest 100 runs still counts as running", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  await begin("implement");
  for (let i = 0; i < 150; i++) world.gh.addRun(8000 + i, "smoke", 99, { status: "completed" });
  for (let i = 0; i < 101; i++) world.gh.addRun(9000 + i, "smoke", 99);

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.match(exit.output, /Waiting: implement is running/);
});

test("when Actions can't say what runs, the route fails and starts nothing", async () => {
  ticket();
  world.gh.failActions = true;

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Hello.").id });

  assert.equal(exit.code, 1);
  assert.match(exit.output, /500/);
  world.gh.failActions = false;
  assert.deepEqual(started(), []);
});

test("input while a task that isn't interruptible runs waits for it, also before its begin", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const early = world.gh.comment(7, "ruben", "Before it began.");

  const queued = await world.route({ number: 7, comment_id: early.id });
  await begin("implement");
  const late = world.gh.comment(7, "ruben", "While it runs.");
  const running = await world.route({ number: 7, comment_id: late.id });

  assert.match(queued.output, /Waiting: implement is running on .*#7, so the input waits for it/);
  assert.match(running.output, /Waiting: implement is running/);
  assert.deepEqual(started(), [`implement · ${REPO}#7 · in_progress`]);
  assert.deepEqual(world.gh.subject(7).labels.sort(), [
    "agent:implement",
    "agent:input-pending",
    "agent:working",
  ]);
});

test("input right after implement starts waits for it, while the runs list doesn't show the run yet", async () => {
  ticket();
  world.gh.unlistsQueuedRuns = true;
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "And a footer.").id });

  assert.match(exit.output, /Waiting: implement is running on .*#7, so the input waits for it/);
  assert.deepEqual(started(), [`implement · ${REPO}#7 · queued`]);
  assert.ok(world.gh.subject(7).labels.includes("agent:input-pending"));
  assert.deepEqual(
    world.gh.working(7).map((w) => w.replace(/^\S+ /, "")),
    ["Building… Then I'll read your new comment."],
  );
});

test("input right after a comment response starts restarts it, while the runs list doesn't show the run yet", async () => {
  ticket();
  world.gh.unlistsQueuedRuns = true;
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Two.").id });

  assert.match(exit.output, /Started comment-response on .*#7, in place of its run in progress/);
  assert.deepEqual(started(), [
    `comment-response · ${REPO}#7 · completed`,
    `comment-response · ${REPO}#7 · queued`,
  ]);
  const [, run] = world.gh.workflowRuns;
  assert.deepEqual(world.gh.working(7), [`${String(run?.id)} Thinking…`], "one working comment, taken over");
});

test("a young working comment no run has claimed yet counts as the task its tag names, starting", async () => {
  ticket();
  world.gh.tickMs = 1000;
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working (unclaimed) task=implement -->");

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.match(exit.output, /Waiting: implement is running/);
  assert.deepEqual(world.gh.working(7), ["(unclaimed) Building… Then I'll read your new comment."]);
  assert.deepEqual(started(), []);
});

test("an unclaimed working comment that's old, or whose tag names no task, counts for nothing", async () => {
  ticket();
  world.gh.tickMs = 1000;
  world.gh.comment(
    7,
    BOT_LOGIN,
    "Building…\n\n<!-- factory-working (unclaimed) task=implement -->",
  ).createdAt = "2026-01-01T00:00:00Z";
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working (unclaimed) -->");

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Go.").id });

  assert.match(exit.output, /Started comment-response/);
});

test("the working comment's tag names its task, unclaimed and once its run claims it", async () => {
  ticket();

  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  const [run] = world.gh.workflowRuns;
  const tags = world.gh.subject(7).comments.map((c) => /<!-- factory-working .* -->$/.exec(c.body)?.[0]);
  assert.deepEqual(tags, [`<!-- factory-working ${String(run?.id)} task=implement -->`]);
});

test("a smoke run that starts unclaimed and unlisted is at work: input waits for it, and agent:working stays", async () => {
  ticket().labels.push("agent:smoke");
  world.gh.tickMs = 1000;
  world.gh.unlistsQueuedRuns = true;
  world.gh.startsWithoutRunId = true;
  world.gh.unlistedRuns = 5;
  await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:smoke",
    actor: BOT_LOGIN,
  });
  const unclaimed = world.gh.subject(7).comments.at(-1)?.body;

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.match(unclaimed ?? "", /<!-- factory-working \(unclaimed\) task=smoke -->$/);
  assert.match(exit.output, /Waiting: smoke is running/);
  assert.deepEqual(started(), [`smoke · ${REPO}#7 · queued`]);
  assert.deepEqual(world.gh.subject(7).labels.sort(), [
    "agent:implement",
    "agent:input-pending",
    "agent:smoke",
    "agent:working",
  ]);
});

test("a retro that is starting, unclaimed and unlisted, keeps a second agent:retro from starting another", async () => {
  world.branch("agent/6");
  const subject = world.gh.addSubject(8, "pr", "agent/6");
  subject.labels.push("agent:retro", "agent:working");
  subject.state = "MERGED";
  world.gh.tickMs = 1000;
  world.gh.comment(8, BOT_LOGIN, "Thinking…\n\n<!-- factory-working (unclaimed) task=retro -->");

  const exit = await world.route({
    number: 8,
    event: "pull_request",
    action: "labeled",
    label: "agent:retro",
  });

  assert.match(exit.output, /Ignored: a retro is at work on .*#8/);
  assert.deepEqual(started(), []);
  assert.ok(subject.labels.includes("agent:working"));
});

test("a working comment's run that Actions can't read counts as at work, with a line in the log", async (t) => {
  ticket();
  world.gh.failRunReads = true;
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working 8001 task=implement -->");
  const log = t.mock.method(console, "error", () => undefined);

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.match(exit.output, /Waiting: implement is running/);
  assert.ok(log.mock.calls.some((call) => String(call.arguments[0]).includes("Run 8001 ")));
});

test("a working comment whose run works on another subject doesn't count here", async () => {
  ticket();
  world.gh.addRun(8001, "implement", 99, { status: "queued" });
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working 8001 -->");
  world.gh.unlistsQueuedRuns = true;

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Go.").id });

  assert.match(exit.output, /Started comment-response/);
});

test("a work task's end leaves agent:working on while another work run is at work there", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const first = await begin("implement", 7, { reply: "I opened #9." });
  await first.run();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  await first.end();
  const afterFirst = world.gh.subject(7).labels.includes("agent:working");
  const firstRun = world.gh.workflowRuns[0];
  if (firstRun) firstRun.status = "completed";
  await finish(await begin("implement"));

  assert.deepEqual(started(), [`implement · ${REPO}#7 · completed`, `implement · ${REPO}#7 · completed`]);
  assert.equal(afterFirst, true, "the second implement is at work");
  assert.deepEqual(workingLabel(), ["labeled", "unlabeled"]);
});

test("a human's work task cancels a comment response that is still starting, found by its working comment", async () => {
  ticket();
  world.gh.tickMs = 1000;
  const comment = world.gh.comment(
    7,
    BOT_LOGIN,
    "Thinking…\n\n<!-- factory-working (unclaimed) task=comment-response -->",
  );
  world.gh.addRun(8001, "comment-response", 7, { status: "queued" }).title +=
    ` · comment ${String(comment.id)}`;
  world.gh.unlistsQueuedRuns = true;

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  assert.match(exit.output, /Started implement/);
  assert.equal(world.gh.workflowRuns[0]?.conclusion, "cancelled");
});

test("a comment response still starting that can't be found yet runs on beside the work task, and the log says so", async (t) => {
  ticket();
  world.gh.tickMs = 1000;
  world.gh.comment(7, BOT_LOGIN, "Thinking…\n\n<!-- factory-working (unclaimed) task=comment-response -->");
  const log = t.mock.method(console, "error", () => undefined);

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  assert.match(exit.output, /Started implement/);
  assert.ok(
    log.mock.calls.some((call) =>
      /comment-response .* wasn't found to cancel/.test(String(call.arguments[0])),
    ),
  );
});

test("input pending with no run at work, as behind an orphaned working comment, is routed on, with a line in the log", async (t) => {
  ticket().labels.push("agent:input-pending");
  world.gh.comment(7, "ruben", "Still there?");
  world.gh.comment(
    7,
    BOT_LOGIN,
    "Building…\n\n<!-- factory-working (unclaimed) task=implement -->",
  ).createdAt = "2026-01-01T00:00:00Z";
  const log = t.mock.method(console, "log", () => undefined);

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "bug" });

  assert.match(exit.output, /Ignored: no route for issues labeled/);
  assert.match(exit.output, /Started comment-response on .*#7\./);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · queued`]);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:implement"]);
  assert.ok(
    log.mock.calls.some((call) =>
      String(call.arguments[0]).includes(
        `Sending on the input pending on ${REPO}#7: no run is at work there.`,
      ),
    ),
  );
});

test("input pending with no run at work goes with new input: one comment response answers both", async () => {
  ticket().labels.push("agent:input-pending");
  world.gh.comment(7, "ruben", "Still there?");

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Hello?").id });

  assert.match(exit.output, /Started comment-response/);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · queued`]);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:implement"]);
});

test("a run Actions can't read that a re-run of it has replied for no longer holds input", async () => {
  ticket();
  world.gh.failRunReads = true;
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working 8001 task=implement -->");
  world.gh.comment(
    7,
    BOT_LOGIN,
    `I opened #9.\n\n<!-- factory-reply 8001-2 ${world.gh.now()} task=implement -->`,
  );

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Thanks!").id });

  assert.match(exit.output, /Started comment-response/);
});

test("a work task's retry that can't be started takes agent:working off in the end's second pass", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  world.gh.failStart = (_, inputs) => inputs.try === "2";
  await finish(await begin("implement", 7, { complete: false }));

  assert.deepEqual(workingLabel(), ["labeled", "unlabeled"]);
  assert.deepEqual(world.gh.replies(7), ["I couldn't finish implementing this. Reply to try again."]);
});

test("a human's work task cancels a comment response the runs list doesn't show yet, found by its claimed comment", async () => {
  ticket();
  world.gh.unlistsQueuedRuns = true;
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  assert.match(exit.output, /Started implement/);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · completed`, `implement · ${REPO}#7 · queued`]);
  assert.equal(world.gh.workflowRuns[0]?.conclusion, "cancelled");
});

/** What happened to agent:working on subject `number`, as its label events. */
const workingLabel = (number = 7) =>
  world.gh.labelEvents.filter((e) => e.number === number && e.label === "agent:working").map((e) => e.action);

test("agent:working goes on as the router starts a work task: before the run's start, under the lock", async () => {
  ticket();
  const atStart: { file: string; labelled: boolean; locked: boolean }[] = [];
  world.gh.failStart = (file, inputs) => {
    const number = Number(inputs.number);
    const labelled = world.gh.subject(number).labels.includes("agent:working");
    const locked = world.redis.get(lockKey({ repo: parseRepo(REPO), key: inputs.number ?? "" })) !== null;
    atStart.push({ file, labelled, locked });
    return false;
  };

  ticket(8).labels.push("agent:plan");

  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  await world.route({ number: 8, event: "issues", action: "labeled", label: "agent:plan" });

  assert.deepEqual(atStart, [
    { file: "implement.yml", labelled: true, locked: true },
    { file: "plan.yml", labelled: false, locked: true },
  ]);
});

test("a work task whose run can't be started leaves no agent:working", async () => {
  ticket();
  world.gh.failStart = () => true;

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  assert.equal(exit.code, 1);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:implement"]);
  assert.deepEqual(world.gh.working(7), []);
});

test("agent:working stays on across a retry of a work task, and comes off after its last try", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  await finish(await begin("implement", 7, { complete: false }));
  const handedOver = workingLabel();
  const during = world.gh.subject(7).labels.includes("agent:working");
  await finish(await begin("implement"));

  assert.deepEqual(started(), [
    `implement · ${REPO}#7 · completed`,
    `implement · ${REPO}#7 · try 2 · completed`,
  ]);
  assert.deepEqual(handedOver, ["labeled"], "no flicker between the tries");
  assert.equal(during, true);
  assert.deepEqual(workingLabel(), ["labeled", "unlabeled"]);
});

test("a work task's end takes agent:working off before the comment response it sends pending input to", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const job = await begin("implement");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "While it runs.").id });
  await finish(job);
  await finish(await begin("comment-response", 7, { reply: "It's in." }));

  assert.deepEqual(started(), [
    `implement · ${REPO}#7 · completed`,
    `comment-response · ${REPO}#7 · completed`,
  ]);
  assert.deepEqual(workingLabel(), ["labeled", "unlabeled"]);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:implement"]);
});

test("an interruptible run never takes agent:working off: a comment response that hands off to implement", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Please implement it.").id });
  const response = await begin("comment-response");
  world.gh.subject(7).labels.push("agent:implement");
  const label = { event: "issues", action: "labeled", label: "agent:implement", actor: BOT_LOGIN };
  await world.route({ number: 7, ...label });
  await response.run();
  await response.end();

  assert.deepEqual(workingLabel(), ["labeled"]);
  assert.ok(world.gh.subject(7).labels.includes("agent:working"));
});

test("a stale agent:working, with no work task at work, comes off with a line in the log, and the event routes without it", async (t) => {
  ticket().labels.push("agent:working");
  world.gh.addRun(8001, "implement", 7, { status: "completed" });
  world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working 8001 -->");
  const log = t.mock.method(console, "log", () => undefined);

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Hello?").id });

  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(
    lines.filter((line) => line.includes("agent:working")),
    [`Cleared agent:working on ${REPO}#7: no work task is at work there.`],
  );
  assert.match(exit.output, /Started comment-response/);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:implement"]);
});

test("agent:working with its work run at work stays on, and input waits for that run", async () => {
  ticket();
  world.gh.unlistsQueuedRuns = true;
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Hi.").id });

  assert.match(exit.output, /Waiting: implement is running/);
  assert.deepEqual(workingLabel(), ["labeled"]);
});

test("input waiting for implement shows in its working comment, and implement's end starts its answer", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const job = await begin("implement");
  const waits = await world.route({
    number: 7,
    comment_id: world.gh.comment(7, "ruben", "While it runs.").id,
  });
  const whileWaiting = world.gh.working(7).map((w) => w.replace(/^\S+ /, ""));
  await job.run();
  const end = await job.end();

  assert.match(waits.output, /Waiting: implement is running/);
  assert.deepEqual(whileWaiting, ["Building… Then I'll read your new comment."]);
  assert.equal(end.code, 0, end.output);
  assert.match(end.output, /Started comment-response on .*#7\./, "the end routed it, in process");
  assert.deepEqual(started(), [
    `implement · ${REPO}#7 · in_progress`,
    `comment-response · ${REPO}#7 · queued`,
  ]);
  const [, answer] = world.gh.workflowRuns;
  assert.deepEqual(
    world.gh.working(7),
    [`${String(answer?.id)} Thinking…`],
    "implement's comment went with it",
  );
  assert.equal(world.gh.subject(7).labels.includes("agent:input-pending"), false);
});

test("new input on an interruptible run keeps its working comment: the new run takes it over and deletes it", async () => {
  ticket();
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });
  const first = await begin("comment-response");
  const [comment] = world.gh.subject(7).comments.filter((c) => c.author === BOT_LOGIN);
  assert.ok(comment);

  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Two.").id });
  // The concurrency group cancelled the first run: its job is stopped, and its end runs.
  await first.cancelRun();
  await first.end();
  const afterFirst = world.gh.working(7);
  const second = await begin("comment-response", 7, { reply: "One and two." });
  const duringSecond = world.gh.working(7);
  await finish(second);

  const [, run] = world.gh.workflowRuns;
  assert.ok(run);
  assert.equal(run.inputs["working-comment"], String(comment.id), "the new run was handed the same comment");
  assert.deepEqual(afterFirst, [`${String(run.id)} Thinking…`], "the interrupted run left it alone");
  assert.deepEqual(duringSecond, afterFirst);
  assert.deepEqual(world.gh.working(7), [], "the new run deleted it at its end");
  assert.equal(
    world.gh.writes.filter((w) => w.startsWith("comment ")).length,
    2,
    "one working comment, one reply",
  );
});

test("an event the chain guard stops posts no working comment", async () => {
  ticket();
  for (const run of [1, 2, 3])
    world.gh.comment(7, BOT_LOGIN, `Done.\n\n<!-- factory-reply ${String(run)}-1 ${world.gh.now()} -->`);

  const exit = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:implement",
    actor: BOT_LOGIN,
  });

  assert.match(exit.output, /Stopped: implement/);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(started(), []);
});

test("smoke runs the App starts, as the daily canary's, never trip the chain guard nor count for it", async () => {
  ticket().labels.push("agent:smoke");
  const smoke = { number: 7, event: "issues", action: "labeled", label: "agent:smoke", actor: BOT_LOGIN };
  const outputs = [];
  for (let i = 0; i < 4; i++) {
    outputs.push((await world.route(smoke)).output);
    await finish(await begin("smoke"));
  }
  const implement = await world.route({ ...smoke, label: "agent:implement" });

  for (const output of outputs) assert.match(output, /Started smoke/);
  assert.equal(world.gh.subject(7).comments.filter((c) => c.body.startsWith("I've paused")).length, 0);
  assert.equal(world.gh.subject(7).labels.includes("needs-human"), false);
  assert.match(implement.output, /Started implement/, "the smoke runs don't count for other tasks");
});

test("needs-human never holds back a smoke run", async () => {
  ticket().labels.push("agent:smoke", "needs-human");

  const exit = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:smoke",
    actor: BOT_LOGIN,
  });

  assert.match(exit.output, /Started smoke/);
});

test("input while comment response runs starts it again, and the new run cancels the old one", async () => {
  ticket();
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });
  await begin("comment-response");

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Two.").id });

  assert.match(exit.output, /Started comment-response on .*#7, in place of its run in progress/);
  assert.deepEqual(started(), [
    `comment-response · ${REPO}#7 · completed`,
    `comment-response · ${REPO}#7 · queued`,
  ]);
  assert.equal(world.gh.workflowRuns[0]?.conclusion, "cancelled");
});

test("a run whose job has ended its work no longer counts as running", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const job = await begin("implement");
  await job.run();
  await job.end();

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Thanks!").id });

  assert.match(exit.output, /Started comment-response/);
});

test("starting a work task cancels the comment response on the same subject", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent:smoke");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Hello.").id });
  await begin("comment-response");

  const exit = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:smoke" });

  assert.match(exit.output, /Started smoke/);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · completed`, `smoke · ${REPO}#7 · queued`]);
});

test("the chain guard stops a 4th run without human input, until a human writes", async () => {
  ticket();
  for (let i = 0; i < 3; i++) {
    await world.route({
      number: 7,
      event: "issues",
      action: "labeled",
      label: "agent:implement",
      actor: BOT_LOGIN,
    });
    await finish(await begin("implement"));
  }

  const stopped = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:implement",
    actor: BOT_LOGIN,
  });
  const replies = () => world.gh.subject(7).comments.filter((c) => c.body.startsWith("I've paused"));
  const paused = replies().map((c) => [c.author, c.body]);
  const blocked = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:implement",
    actor: BOT_LOGIN,
  });
  const human = await world.route({
    number: 7,
    comment_id: world.gh.comment(7, "ruben", "Try once more.").id,
  });

  assert.match(stopped.output, /Stopped: implement on .*#7 after 3 runs without human input/);
  assert.deepEqual(paused, [
    [BOT_LOGIN, "I've paused after 3 runs without your input. Reply to continue.\n\n<!-- factory-paused -->"],
  ]);
  assert.equal(replies().length, 1, "paused once, not again for the events it holds back");
  assert.match(blocked.output, /Ignored: .*#7 waits for a human \(needs-human\)/);
  assert.match(human.output, /Started comment-response/);
  assert.equal(world.gh.subject(7).labels.includes("needs-human"), false);
  assert.equal(world.gh.workflowRuns.length, 4);
});

test("agent:plan starts plan, input on that ticket goes to plan, and new input restarts it", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent:plan");

  const labeled = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:plan" });
  await begin("plan");
  const restarted = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Blue.").id });

  assert.match(labeled.output, /Started plan/);
  assert.match(restarted.output, /Started plan on .*#7, in place of its run in progress/);
  assert.deepEqual(started(), [`plan · ${REPO}#7 · completed`, `plan · ${REPO}#7 · queued`]);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:plan"], "plan is interruptible: no agent:working");
});

test("agent on a ticket without a task label starts triage, and makes the ticket's input count", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");

  const labeled = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent" });
  const [first] = world.gh.workflowRuns;
  assert.ok(first);
  first.status = "completed";
  const comment = await world.route({
    number: 7,
    comment_id: world.gh.comment(7, "ruben", "Help me plan this.").id,
  });

  assert.match(labeled.output, /Started triage/);
  assert.match(comment.output, /Started comment-response/);
});

test("a ticket created with agent and a task label starts only that task, whichever label comes first", async () => {
  const cases = [
    [7, "agent:plan", true],
    [8, "agent:plan", false],
    [9, "agent:implement", true],
    [10, "agent:implement", false],
  ] as const;
  for (const [number, task, agentFirst] of cases) {
    world.gh.addSubject(number, "ticket").labels.push("agent", task);
    const order = agentFirst ? ["agent", task] : [task, "agent"];
    const exits = [];
    for (const label of order)
      exits.push(await world.route({ number, event: "issues", action: "labeled", label }));

    const agent = exits[order.indexOf("agent")];
    assert.match(agent?.output ?? "", /Ignored: no route for issues labeled on .*#\d+/);
  }

  assert.deepEqual(started(), [
    `plan · ${REPO}#7 · queued`,
    `plan · ${REPO}#8 · queued`,
    `implement · ${REPO}#9 · queued`,
    `implement · ${REPO}#10 · queued`,
  ]);
});

test("a ticket created with only agent starts only triage", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");

  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent" });

  assert.deepEqual(started(), [`triage · ${REPO}#7 · queued`]);
});

test("agent the App adds starts no triage: a retro ticket waits for a person's comment or label", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "retro");

  const byApp = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent",
    actor: BOT_LOGIN,
  });
  const comment = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Go ahead.").id });

  assert.match(byApp.output, /Ignored: no route for issues labeled on .*#7/);
  assert.deepEqual(started(), [`comment-response · ${REPO}#7 · queued`]);
  assert.match(comment.output, /Started comment-response/);
});

test("agent on a PR without agent:review starts triage", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent");

  const pr = await world.route({ number: 8, event: "pull_request", action: "labeled", label: "agent" });

  assert.match(pr.output, /Started triage on .*#8/);
});

test("a PR created with agent and agent:review starts only a review, whichever label comes first", async () => {
  world.branch("agent/7");
  for (const number of [8, 9])
    world.gh.addSubject(number, "pr", "agent/7").labels.push("agent", "agent:review");

  const exits = [];
  for (const [number, labels] of [
    [8, ["agent", "agent:review"]],
    [9, ["agent:review", "agent"]],
  ] as const) {
    for (const label of labels)
      exits.push(
        await world.route({ number, event: "pull_request", action: "labeled", label, actor: BOT_LOGIN }),
      );
  }

  assert.deepEqual(
    exits.map((exit) => /^\w+/.exec(exit.output)?.[0]),
    ["Ignored", "Started", "Started", "Ignored"],
  );
  assert.deepEqual(started(), [`review · ${REPO}#8 · queued`, `review · ${REPO}#9 · queued`]);
});

test("triage hands off with a task label, and finishes its own run beside the task it started", async () => {
  const subject = world.gh.addSubject(7, "ticket");
  subject.labels.push("agent");
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent" });
  await begin("triage");
  subject.labels.push("agent:plan");

  const exit = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:plan",
    actor: BOT_LOGIN,
  });

  assert.match(exit.output, /Started plan/);
  assert.deepEqual(started(), [`triage · ${REPO}#7 · in_progress`, `plan · ${REPO}#7 · queued`]);
});

test("comment response hands off with a label, and finishes its own run", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Please implement it.").id });
  await begin("comment-response");
  world.gh.subject(7).labels.push("agent:implement");

  const exit = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:implement",
    actor: BOT_LOGIN,
  });

  assert.match(exit.output, /Started implement/);
  assert.deepEqual(started(), [
    `comment-response · ${REPO}#7 · in_progress`,
    `implement · ${REPO}#7 · queued`,
  ]);
});

test("each task starts in the concurrency group its task table says, cancelling as it's interruptible", async () => {
  const labels: Record<TaskName, string> = {
    implement: "agent:implement",
    "comment-response": "agent",
    triage: "agent",
    plan: "agent:plan",
    review: "agent:review",
    smoke: "agent:smoke",
    retro: "agent:retro",
  };
  world.branch("agent/6");
  for (const task of Object.keys(TASKS) as TaskName[]) {
    world.gh.workflowRuns.length = 0;
    // Review works on a PR, retro on a closed one; every other task here on a ticket.
    const kind = task === "review" || task === "retro" ? "pr" : "ticket";
    const subject = world.gh.addSubject(7, kind, "agent/6");
    subject.labels.push(labels[task]);
    if (task === "retro") subject.state = "MERGED";

    // Comment response starts on input; every other task on its label.
    const exit = await world.route(
      task === "comment-response"
        ? { number: 7, comment_id: world.gh.comment(7, "ruben", "Hello.").id }
        : {
            number: 7,
            event: kind === "pr" ? "pull_request" : "issues",
            action: "labeled",
            label: labels[task],
          },
    );

    assert.match(exit.output, new RegExp(`Started ${task} `));
    const [run] = world.gh.workflowRuns;
    assert.ok(run);
    assert.equal(run.group, `factory-${REPO}-7-${TASKS[task].group}`, task);
    assert.equal(run.cancelInProgress, TASKS[task].interruptible, task);
  }
});

test("needs-human holds back the App's events, not a human's label", async () => {
  ticket().labels.push("needs-human", "agent:plan");

  const app = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:plan",
    actor: BOT_LOGIN,
  });
  const human = await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:plan" });

  assert.match(app.output, /Ignored: .*#7 waits for a human \(needs-human\)/);
  assert.match(human.output, /Started plan/);
});

test("a human's edit to the App's comment isn't input; an edit to their own handled comment is", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent:plan");
  const question = world.gh.comment(7, BOT_LOGIN, "❓ Q1 …");
  const answer = world.gh.comment(7, "ruben", "Blue.");
  await world.job({ number: 7, task: "plan", interruptible: true }).all();

  world.gh.editComment(question, "ruben", "❓ Q1 … yes");
  const app = await world.route({ number: 7, action: "edited", comment_id: question.id });
  world.gh.editComment(answer, "ruben", "Green.");
  const own = await world.route({ number: 7, action: "edited", comment_id: answer.id });

  assert.match(app.output, /Ignored: comment \d+ on .*#7 isn't human input/);
  assert.match(own.output, /Started plan/);
});

test("a hand-off re-adds agent:implement on the ticket: the removal is ignored, the label starts implement", async () => {
  const ticket = world.gh.addSubject(7, "ticket");
  ticket.labels.push("agent", "planned", "agent:implement");
  const app = { number: 7, event: "issues", actor: BOT_LOGIN };

  // gh issue edit 7 --remove-label agent:implement
  ticket.labels = ["agent", "planned"];
  const unlabeled = [await world.route({ ...app, action: "unlabeled", label: "agent:implement" })];
  // gh issue edit 7 --add-label agent:implement
  ticket.labels.push("agent:implement");
  const added = await world.route({ ...app, action: "labeled", label: "agent:implement" });

  for (const exit of unlabeled) assert.match(exit.output, /Ignored: no route for issues unlabeled/);
  assert.match(added.output, /Started implement/);
});

test("a malformed event fails the run, naming what's wrong", async () => {
  const exit = await world.route({ number: 7, kind: "issue" as "ticket" });

  assert.equal(exit.code, 1);
  assert.match(exit.output, /The event's kind must be ticket or pr, not 'issue'/);
});

/** A reply of the App's, tagged as run `runId` that started at `startedAt`. */
const reply = (number: number, runId: number, startedAt: string) =>
  world.gh.comment(number, BOT_LOGIN, `🤖 A reply.\n\n<!-- factory-reply ${String(runId)} ${startedAt} -->`);

test("input older than three runs' replies, as a redelivered comment, still trips the chain guard", async () => {
  ticket().labels.push("needs-human");
  const comment = world.gh.comment(7, "ruben", "Seen already.");
  for (const runId of [1, 2, 3]) reply(7, runId, world.gh.now());

  const exit = await world.route({ number: 7, comment_id: comment.id });

  assert.match(exit.output, /Stopped: comment-response on .*#7 after 3 runs without human input/);
  assert.equal(world.gh.subject(7).labels.includes("needs-human"), true);
  assert.equal(world.gh.replies(7).at(-1), "I've paused after 3 runs without your input. Reply to continue.");
});

test("the chain guard counts the runs that started after the last human input, each once", async () => {
  ticket();
  const before = world.gh.now();
  const comment = world.gh.comment(7, "ruben", "Go on.");
  reply(7, 1, before);
  reply(7, 2, world.gh.now());
  reply(7, 2, world.gh.now());
  reply(7, 3, world.gh.now());

  const exit = await world.route({ number: 7, comment_id: comment.id });

  assert.match(exit.output, /Started comment-response/, "two runs since the input, not four replies");
});

test("failed runs count for the chain guard, and their input stays unhandled past the pause", async () => {
  ticket();
  const input = world.gh.comment(7, "ruben", "Please do this.");
  // The last of three tries: its reply counts all three.
  await world.job({ number: 7, try: 3, claude: { complete: false } }).all();

  const app = { number: 7, event: "issues", action: "labeled", label: "agent:implement", actor: BOT_LOGIN };
  const stopped = await world.route(app);
  const retry = world.gh.comment(7, "ruben", "Try again.");
  await world.route({ number: 7, comment_id: retry.id });
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.match(stopped.output, /Stopped: implement on .*#7 after 3 runs without human input/);
  assert.equal(
    readFileSync(log, "utf8").split("Changes:\n").at(-1),
    `- new comment: ${input.url}\n- new comment: ${retry.url}\n`,
  );
});

test("working comments don't count for the chain guard", async () => {
  ticket();
  world.gh.comment(7, "ruben", "Go on.");
  for (const run of [1, 2, 3])
    world.gh.comment(7, BOT_LOGIN, `Thinking…\n\n<!-- factory-working ${String(run)}-1 -->`);

  const exit = await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:implement",
    actor: BOT_LOGIN,
  });

  assert.match(exit.output, /Started implement/);
});

/** A factory PR, #8 from `agent/7`, with `labels`. */
const pr = (...labels: string[]) => {
  world.branch("agent/7");
  const subject = world.gh.addSubject(8, "pr", "agent/7");
  subject.labels.push(...labels);
  return subject;
};

test("agent:review on a PR starts a review, and every later push to it starts a new one", async () => {
  pr("agent", "agent:review");

  const labeled = await world.route({
    number: 8,
    event: "pull_request",
    action: "labeled",
    label: "agent:review",
  });
  await begin("review", 8);
  const pushed = await world.route({ number: 8, event: "pull_request", action: "synchronize" });
  await begin("review", 8);
  const byApp = await world.route({
    number: 8,
    event: "pull_request",
    action: "synchronize",
    actor: BOT_LOGIN,
  });

  assert.match(labeled.output, /Started review on .*#8/);
  assert.match(pushed.output, /Started review on .*#8, in place of its run in progress/);
  assert.match(byApp.output, /Started review on .*#8, in place of its run in progress/);
  assert.deepEqual(started(), [
    `review · ${REPO}#8 · completed`,
    `review · ${REPO}#8 · completed`,
    `review · ${REPO}#8 · queued`,
  ]);
});

test("a push to a PR without agent:review starts nothing", async () => {
  pr("agent");

  const exit = await world.route({ number: 8, event: "pull_request", action: "synchronize" });

  assert.match(exit.output, /Ignored: no route for pull_request synchronize on .*#8/);
  assert.deepEqual(started(), []);
});

test("review runs beside comment response: input on the PR doesn't restart a review, nor a review a comment response", async () => {
  pr("agent", "agent:review");
  await world.route({ number: 8, event: "pull_request", action: "labeled", label: "agent:review" });
  await begin("review", 8);

  const comment = await world.route({ number: 8, comment_id: world.gh.comment(8, "ruben", "Why?").id });
  await begin("comment-response", 8);
  const pushed = await world.route({ number: 8, event: "pull_request", action: "synchronize" });

  assert.match(comment.output, /Started comment-response on .*#8\.$/m);
  assert.match(pushed.output, /Started review on .*#8, in place of its run in progress/);
  assert.deepEqual(started(), [
    `review · ${REPO}#8 · completed`,
    `comment-response · ${REPO}#8 · in_progress`,
    `review · ${REPO}#8 · queued`,
  ]);
  assert.deepEqual(world.gh.subject(8).labels, ["agent", "agent:review"], "neither waits: no agent:working");
});

test("the chain guard stops a loop of the App's pushes and reviews, until a human writes", async () => {
  pr("agent", "agent:review");
  const push = { number: 8, event: "pull_request", action: "synchronize", actor: BOT_LOGIN };
  for (let i = 0; i < 3; i++) {
    await world.route(push);
    await finish(await begin("review", 8));
  }

  const stopped = await world.route(push);

  assert.match(stopped.output, /Stopped: review on .*#8 after 3 runs without human input/);
  assert.equal(world.gh.subject(8).labels.includes("needs-human"), true);
  assert.equal(
    world.gh.replies(8).at(-1),
    "I've paused after 3 runs without your input. Reply or push to continue.",
    "a human's push lifts the pause on a PR too",
  );
  assert.match((await world.route(push)).output, /Ignored: .*#8 waits for a human/);
});

test("triage on a PR starts a comment response and a review side by side", async () => {
  const subject = pr("agent");
  await world.route({ number: 8, event: "pull_request", action: "labeled", label: "agent" });
  const triage = await begin("triage", 8, {
    tools: {
      calls: [
        {
          name: "reply",
          args: { text: "I'll answer the open comments and review this PR.", leaves_input: true },
        },
      ],
    },
  });
  // The agent replies, then hands off to both; the cleanup sends input-pending on.
  subject.labels.push("agent:input-pending", "agent:review");
  const review = await world.route({
    number: 8,
    event: "pull_request",
    action: "labeled",
    label: "agent:review",
    actor: BOT_LOGIN,
  });
  await triage.run();
  const end = await triage.end();

  assert.match(review.output, /Started review on .*#8\.$/m);
  assert.match(end.output, /Started comment-response on .*#8\.$/m, "the cleanup sent the input on");
  assert.deepEqual(started(), [
    `triage · ${REPO}#8 · completed`,
    `review · ${REPO}#8 · queued`,
    `comment-response · ${REPO}#8 · queued`,
  ]);
});

test("a failing task tries again until the chain guard stops it, then says so once", async () => {
  ticket();
  const input = world.gh.comment(7, "ruben", "Why?");
  await world.route({ number: 7, comment_id: input.id });
  const working: string[][] = [];
  const ends = [];
  for (let i = 0; i < 3; i++) {
    const job = await begin("comment-response", 7, { complete: false });
    working.push(world.gh.working(7));
    await job.run();
    ends.push((await job.end()).output);
    const run = world.gh.workflowRuns.find((r) => String(r.id) === job.runId);
    if (run) run.status = "completed";
  }

  assert.deepEqual(
    world.gh.workflowRuns.map((run) => run.inputs.try ?? "1"),
    ["1", "2", "3"],
  );
  assert.deepEqual(
    working,
    world.gh.workflowRuns.map((run) => [`${String(run.id)} Thinking…`]),
    "each try takes over the last one's working comment",
  );
  assert.equal(new Set(world.gh.workflowRuns.map((run) => run.inputs["working-comment"])).size, 1);
  assert.deepEqual(
    ends.map((output) => output.includes("Started comment-response")),
    [true, true, false],
    "the third try sends no retry",
  );
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), [
    "I couldn't finish answering you after 3 tries. Reply to try again.",
  ]);
});

test("a push by someone other than the App resets the chain guard's count, but isn't input", async () => {
  pr("agent", "agent:review");
  world.gh.comment(8, "ruben", "Go on.");
  const push = { number: 8, event: "pull_request", action: "synchronize" };
  for (let i = 0; i < 3; i++) {
    await world.route({ ...push, actor: BOT_LOGIN });
    await finish(await begin("review", 8));
  }
  world.gh.push("agent/7", BOT_LOGIN);
  const byApp = await world.route({ ...push, actor: BOT_LOGIN });
  world.gh.push("agent/7", "ruben");
  const byHuman = await world.route({ ...push, actor: "ruben" });

  assert.match(byApp.output, /Stopped: review/);
  assert.match(byHuman.output, /Started review on .*#8\.$/m);
  assert.equal(
    world.gh.workflowRuns.some((run) => run.workflow === "comment-response.yml"),
    false,
  );
});

test("after a failed review, comment response restarts it by taking agent:review off and on again", async () => {
  const subject = pr("agent", "agent:review");
  await world.route({ number: 8, comment_id: world.gh.comment(8, "ruben", "Try again.").id });
  await begin("comment-response", 8);
  const app = { number: 8, event: "pull_request", label: "agent:review", actor: BOT_LOGIN };

  subject.labels = ["agent"];
  const off = await world.route({ ...app, action: "unlabeled" });
  subject.labels.push("agent:review");
  const on = await world.route({ ...app, action: "labeled" });

  assert.match(off.output, /Ignored: no route for pull_request unlabeled/);
  assert.match(on.output, /Started review on .*#8\.$/m);
  assert.deepEqual(started(), [`comment-response · ${REPO}#8 · in_progress`, `review · ${REPO}#8 · queued`]);
});

test("a retry starts its task for every task, also past the chain guard and with needs-human", async () => {
  world.branch("agent/6");
  for (const [i, task] of (Object.keys(TASKS) as TaskName[]).entries()) {
    const number = 20 + i;
    world.gh
      .addSubject(number, task === "review" ? "pr" : "ticket", "agent/6")
      .labels.push("agent", "needs-human");
    for (const run of [1, 2, 3])
      world.gh.comment(
        number,
        BOT_LOGIN,
        `Done.\n\n<!-- factory-reply ${String(run)}-1 ${world.gh.now()} -->`,
      );

    const exit = await world.route({ number, event: "retry", action: null, task, try: 2, actor: BOT_LOGIN });

    assert.match(exit.output, new RegExp(`Started ${task} `), task);
    assert.equal(world.gh.workflowRuns.at(-1)?.inputs.try, "2");
  }
});

test("the quiet tries count for the chain guard: those still at work, and those before a reply", async () => {
  ticket();
  world.gh.comment(7, "ruben", "Go on.");
  world.gh.comment(7, BOT_LOGIN, `Done.\n\n<!-- factory-reply 1-1 ${world.gh.now()} -->`);
  world.gh.addRun(8001, "comment-response", 7, { try: 3 });
  const app = { number: 7, event: "issues", action: "labeled", label: "agent:implement", actor: BOT_LOGIN };

  const atWork = await world.route(app);
  world.gh.workflowRuns.length = 0;
  world.gh.subject(7).labels = ["agent:implement"];
  world.gh.comment(
    7,
    BOT_LOGIN,
    `Gave up.\n\n<!-- factory-reply 2-1 ${world.gh.now()} failed task=implement tries=3 -->`,
  );
  const replied = await world.route(app);

  assert.match(
    atWork.output,
    /Stopped: implement on .*#7 after 3 runs/,
    "1 reply, and 2 quiet tries before the one at work",
  );
  assert.match(replied.output, /Stopped: implement on .*#7 after 4 runs/);
});

test("a second input-pending for the same input replaces the first comment response it started", async () => {
  ticket();
  const pending = { number: 7, event: "input-pending", action: null, actor: BOT_LOGIN };

  await world.route(pending);
  await world.route(pending);

  assert.deepEqual(started(), [
    `comment-response · ${REPO}#7 · completed`,
    `comment-response · ${REPO}#7 · queued`,
  ]);
});

test("a push by someone other than the App lifts needs-human", async () => {
  pr("agent", "agent:review", "needs-human");
  world.gh.push("agent/7", "ruben");

  const exit = await world.route({ number: 8, event: "pull_request", action: "synchronize", actor: "ruben" });

  assert.match(exit.output, /Started review/);
  assert.deepEqual(world.gh.subject(8).labels, ["agent", "agent:review"]);
});

test("agent:review added while a review is at work starts nothing: only a push restarts it", async () => {
  pr("agent", "agent:review");
  await world.route({ number: 8, event: "pull_request", action: "labeled", label: "agent:review" });
  await begin("review", 8);

  const labeled = await world.route({
    number: 8,
    event: "pull_request",
    action: "labeled",
    label: "agent:review",
    actor: BOT_LOGIN,
  });

  assert.match(labeled.output, /Ignored: a review is already at work on .*#8/);
  assert.deepEqual(started(), [`review · ${REPO}#8 · in_progress`]);
});

test("pending input is answered past the chain guard: it is a human's, waiting for its answer", async () => {
  ticket();
  world.gh.comment(7, "ruben", "Please start with the header.");
  world.gh.comment(
    7,
    BOT_LOGIN,
    `Gave up.\n\n<!-- factory-reply 1-1 ${world.gh.now()} failed task=implement tries=3 -->`,
  );

  const exit = await world.route({ number: 7, event: "input-pending", action: null, actor: BOT_LOGIN });

  assert.match(exit.output, /Started comment-response/);
  assert.deepEqual(world.gh.replies(7), ["Gave up."]);
});

test("a run's end waits for the router's takeover of its working comment, and then leaves it alone", async () => {
  ticket();
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });
  const first = await begin("comment-response", 7, { reply: "One answer." });
  await first.run();
  const key = lockKey({ repo: parseRepo(REPO), key: "7" });
  const tries = () => world.redis.commands.filter((c) => c.startsWith(`SET ${key} `)).length;
  // The router holds the lock as the end starts, and hands the comment to a new run meanwhile.
  world.redis.keys.set(key, { value: "the router", expiresAt: Infinity });
  const state = { ended: false };
  const end = first.end().finally(() => (state.ended = true));
  while (tries() < 2 && !state.ended) await new Promise((resolve) => setTimeout(resolve, 10));
  const [comment] = world.gh.subject(7).comments.filter((c) => c.body.includes("factory-working"));
  assert.ok(comment, "the end waited before it deleted anything");
  world.gh.addRun(8001, "comment-response", 7, { status: "queued" });
  comment.body = "Thinking…\n\n<!-- factory-working 8001 -->";
  world.redis.keys.delete(key);

  assert.equal((await end).code, 0);
  assert.deepEqual(world.gh.working(7), ["8001 Thinking…"], "the new run's comment survived");
  assert.deepEqual(world.gh.replies(7), ["One answer."]);
});

test("a working comment that's gone by the takeover gets a new one for the new run", async () => {
  ticket();
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "One.").id });
  await begin("comment-response");
  const subject = world.gh.subject(7);
  world.gh.afterNextRead(() => {
    subject.comments = subject.comments.filter((c) => !c.body.includes("factory-working"));
  });

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Two.").id });

  assert.match(exit.output, /Started comment-response/);
  const [, run] = world.gh.workflowRuns;
  const [working] = subject.comments.filter((c) => c.body.includes("factory-working"));
  assert.ok(run && working);
  assert.equal(run.inputs["working-comment"], String(working.id));
  assert.deepEqual(world.gh.working(7), [`${String(run.id)} Thinking…`]);
});

test("input waiting for a run whose working comment is gone still waits", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  await begin("implement");
  const subject = world.gh.subject(7);
  world.gh.afterNextRead(() => {
    subject.comments = subject.comments.filter((c) => !c.body.includes("factory-working"));
  });

  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.equal(exit.code, 0, exit.output);
  assert.match(exit.output, /Waiting: implement is running/);
});

test("a re-run by hand, whose first attempt's end deleted the comment it was handed, posts and deletes its own", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  const options = { number: 7, runId: String(run.id), workingComment: Number(run.inputs["working-comment"]) };
  await world.job(options).all();
  const rerun = world.job({ ...options, attempt: 2 });

  await rerun.begin();
  const during = world.gh.working(7);
  await rerun.run();
  const end = await rerun.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(during, [`${String(run.id)} Building…`]);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), [
    "I've finished implementing this.",
    "I've finished implementing this.",
  ]);
});

test("a re-run by hand owns the working comment its first attempt was handed, when that's still there", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  const rerun = world.job({
    number: 7,
    runId: String(run.id),
    attempt: 2,
    workingComment: Number(run.inputs["working-comment"]),
  });

  const { end } = await rerun.all();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this."]);
});

test("a retry that starts nothing leaves the working comment the router handed on meanwhile", async () => {
  ticket().labels.push("agent");
  await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Why?").id });
  const job = await begin("comment-response", 7, { complete: false });
  await job.run();
  const subject = world.gh.subject(7);
  // The end's own read, then the retry's: as the retry routes, the comment goes to a new run and
  // the ticket closes, so the retry starts nothing.
  world.gh.afterNextRead(() => {
    world.gh.afterNextRead(() => {
      const [comment] = subject.comments.filter((c) => c.body.includes("factory-working"));
      if (comment) comment.body = "Thinking…\n\n<!-- factory-working 8001 -->";
      world.gh.addRun(8001, "comment-response", 7, { status: "queued" });
    });
  });
  subject.state = "CLOSED";
  const end = await job.end();

  assert.match(end.output, /Ignored: .*#7 is closed/);
  assert.deepEqual(world.gh.working(7), ["8001 Thinking…"]);
});

test("a working comment no run claimed is swept once it's old and no run at work was handed it", async () => {
  ticket();
  const old = world.gh.comment(7, BOT_LOGIN, "Thinking…\n\n<!-- factory-working (unclaimed) -->");
  old.createdAt = "2026-01-01T00:00:00Z";
  const handed = world.gh.comment(7, BOT_LOGIN, "Building…\n\n<!-- factory-working (unclaimed) -->");
  handed.createdAt = "2026-01-01T00:00:00Z";
  world.gh.addRun(8001, "implement", 7).title += ` · comment ${String(handed.id)}`;
  const job = world.job({ number: 7, task: "plan", interruptible: true, claude: { reply: "Planned." } });
  await job.begin();
  // Posted moments before the end reads the subject: a run's start may still claim it.
  const young = world.gh.comment(7, BOT_LOGIN, "Thinking…\n\n<!-- factory-working (unclaimed) -->");
  await job.run();
  await job.end();

  const left = world.gh.subject(7).comments.filter((c) => c.body.includes("factory-working"));
  assert.deepEqual(
    left.map((c) => c.id),
    [handed.id, young.id],
  );
});

/** PR #8 from `agent/7`, with a finding of the App's review in a thread of its own. */
const prWithFinding = () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  return world.gh.reviewComment(8, BOT_LOGIN, "**1 · Standards**: a long name.");
};

test("a reply in a review thread gets its working comment in that thread, which the run deletes at its end", async () => {
  const finding = prWithFinding();
  const reply = world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });

  const exit = await world.route({ number: 8, event: "pull_request_review_comment", comment_id: reply.id });
  const during = world.gh.threadWorking(8);
  const onPr = world.gh.working(8);
  const job = await begin("comment-response", 8, {
    threadReply: { to: finding.id, body: "It says what it fetches." },
  });
  await finish(job);

  assert.match(exit.output, /Started comment-response/);
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  assert.deepEqual(during, [`${String(finding.id)} ${String(run.id)} Thinking…`]);
  assert.deepEqual(onPr, [], "nothing on the PR");
  assert.deepEqual(world.gh.threadWorking(8), [], "the run deleted it at its end");
  assert.deepEqual(world.gh.threadReplies(8), [`${String(finding.id)} It says what it fetches.`]);
  assert.deepEqual(world.gh.replies(8), [], "the answer in the thread is the run's reply");
});

test("input in more than one place keeps the working comment on the PR: a PR comment beside a thread reply", async () => {
  const finding = prWithFinding();
  world.gh.comment(8, "ruben", "And the tests?");
  const reply = world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });

  const exit = await world.route({ number: 8, event: "pull_request_review_comment", comment_id: reply.id });

  assert.match(exit.output, /Started comment-response/);
  const [run] = world.gh.workflowRuns;
  assert.deepEqual(world.gh.working(8), [`${String(run?.id)} Thinking…`]);
  assert.deepEqual(world.gh.threadWorking(8), []);
});

test("input pending in two threads gets its working comment on the PR", async () => {
  const finding = prWithFinding();
  world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });
  world.gh.reviewComment(8, "ruben", "And this line?", { line: 20 });
  world.gh.subject(8).labels.push("agent:input-pending");

  const exit = await world.route({ number: 8, event: "input-pending", action: null, actor: BOT_LOGIN });

  assert.match(exit.output, /Started comment-response/);
  assert.equal(world.gh.working(8).length, 1);
  assert.deepEqual(world.gh.threadWorking(8), []);
});

test("a second reply in the thread takes over the thread's working comment, which the new run deletes", async () => {
  const finding = prWithFinding();
  const one = world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });
  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: one.id });
  const first = await begin("comment-response", 8);
  const two = world.gh.reviewComment(8, "ruben", "And so slow?", { replyTo: finding.id });

  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: two.id });
  await first.cancelRun();
  await first.end();
  const afterFirst = world.gh.threadWorking(8);
  const second = await begin("comment-response", 8, {
    threadReply: { to: finding.id, body: "Both, below." },
  });
  await finish(second);

  const [, run] = world.gh.workflowRuns;
  assert.ok(run);
  assert.deepEqual(afterFirst, [`${String(finding.id)} ${String(run.id)} Thinking…`]);
  assert.deepEqual(world.gh.working(8), []);
  assert.deepEqual(world.gh.threadWorking(8), []);
  assert.equal(
    world.gh.writes.filter((w) => w.startsWith("reply ")).length,
    2,
    "one working comment, one answer",
  );
});

test("a PR comment while a thread's run works moves the working comment to the PR", async () => {
  const finding = prWithFinding();
  const one = world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });
  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: one.id });
  await begin("comment-response", 8);

  await world.route({ number: 8, comment_id: world.gh.comment(8, "ruben", "And the tests?").id });

  const [, run] = world.gh.workflowRuns;
  assert.deepEqual(world.gh.working(8), [`${String(run?.id)} Thinking…`]);
  assert.deepEqual(world.gh.threadWorking(8), []);
});

test("a run's end sweeps a working comment left over in a thread, as on the PR", async () => {
  const finding = prWithFinding();
  const left = world.gh.reviewComment(
    8,
    BOT_LOGIN,
    "Thinking…\n\n<!-- factory-working 8001 task=comment-response -->",
    {
      replyTo: finding.id,
    },
  );
  world.gh.addRun(8001, "comment-response", 8, { status: "completed" });

  await world.job({ number: 8, task: "review", interruptible: true }).all();

  assert.deepEqual(world.gh.threadWorking(8), []);
  assert.ok(world.gh.writes.includes(`delete ${String(left.id)}`));
});

test("a run GitHub still titles by its workflow's name, right after its start, is at work by the working comment it claimed", async () => {
  ticket();
  await world.route({ number: 7, event: "issues", action: "labeled", label: "agent:implement" });
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  run.untitledReads = 100;

  await world.route({
    number: 7,
    event: "issues",
    action: "labeled",
    label: "agent:working",
    actor: BOT_LOGIN,
  });
  const exit = await world.route({ number: 7, comment_id: world.gh.comment(7, "ruben", "Wait.").id });

  assert.ok(world.gh.subject(7).labels.includes("agent:working"), "agent:working stays on");
  assert.match(exit.output, /Waiting: implement is running/);
});

test("a fresh review comment is a thread of its own: its working comment and answer go in it", async () => {
  prWithFinding();
  const fresh = world.gh.reviewComment(8, "ruben", "Why a loop here?", { line: 20 });

  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: fresh.id });
  const [run] = world.gh.workflowRuns;
  const during = world.gh.threadWorking(8);
  const job = await begin("comment-response", 8, {
    threadReply: { to: fresh.id, body: "Pages come one by one." },
  });
  await finish(job);

  assert.deepEqual(during, [`${String(fresh.id)} ${String(run?.id)} Thinking…`]);
  assert.deepEqual(world.gh.working(8), []);
  assert.deepEqual(world.gh.threadWorking(8), []);
  assert.deepEqual(world.gh.threadReplies(8), [`${String(fresh.id)} Pages come one by one.`]);
  assert.deepEqual(world.gh.replies(8), []);
});

test("a fresh review comment and a reply to it are input in one place: their thread", async () => {
  prWithFinding();
  const fresh = world.gh.reviewComment(8, "ruben", "Why a loop here?", { line: 20 });
  const reply = world.gh.reviewComment(8, "ruben", "And not a map?", { replyTo: fresh.id });

  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: reply.id });

  const [run] = world.gh.workflowRuns;
  assert.deepEqual(world.gh.threadWorking(8), [`${String(fresh.id)} ${String(run?.id)} Thinking…`]);
  assert.deepEqual(world.gh.working(8), []);
});

test("a PR comment and a review comment that share an ID are told apart by their kind", async () => {
  const finding = prWithFinding();
  world.gh.addRun(8001, "review", 8);
  const reply = world.gh.reviewComment(8, "ruben", "Why is it long?", { replyTo: finding.id });
  await world.route({ number: 8, event: "pull_request_review_comment", comment_id: reply.id });
  const run = world.gh.workflowRuns.at(-1);
  assert.ok(run);
  const [, , working] = world.gh.subject(8).reviews.flatMap((r) => r.comments);
  assert.ok(working);
  // The review's working comment on the PR, whose ID GitHub's other sequence also gave the thread's.
  world.gh.comment(8, BOT_LOGIN, "Reviewing…\n\n<!-- factory-working 8001 task=review -->").id = working.id;

  const job = await begin("comment-response", 8, { threadReply: { to: finding.id, body: "It says what." } });
  await finish(job);

  assert.equal(run.inputs["working-comment"], `r${String(working.id)}`, "the run is handed a review comment");
  assert.deepEqual(world.gh.threadWorking(8), [], "the run deleted its own, in the thread");
  assert.deepEqual(world.gh.working(8), ["8001 Reviewing…"], "and left the review's alone");
});
