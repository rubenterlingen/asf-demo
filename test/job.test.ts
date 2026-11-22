// An ASF job end to end: begin, run and end, as the composite action runs them.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { TASKS } from "../lib/tasks.ts";
import { BOT_ID, BOT_LOGIN } from "./support/fake-github.ts";
import { World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

const EYES = [{ content: "EYES", by: BOT_LOGIN }];

/** The CHANGES list of the prompt that `log` recorded last. */
const lastChanges = (log: string) => readFileSync(log, "utf8").split("Changes:\n").at(-1);

test("a ticket run works on agent/<n>, ends with the agent's reply and takes its 👀 off the input", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({
    number: 7,
    claude: { commit: { file: "page.md", content: "A page" }, reply: "I opened #9." },
  });

  const { begin, run, end } = await job.all();

  assert.equal(begin.code, 0, begin.output);
  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.filesOn("agent/7"), ["README.md", "page.md"]);
  assert.equal(
    readFileSync(join(job.home, ".gitconfig"), "utf8").includes(
      `${String(BOT_ID)}+${BOT_LOGIN}@users.noreply.github.com`,
    ),
    true,
  );

  assert.deepEqual(
    world.gh.replies(7),
    ["I opened #9."],
    "the agent replied, so the cleanup doesn't, and ASF posts nothing else",
  );
  assert.deepEqual(input.reactions, [], "👀 means working on it: the run is over");
  assert.deepEqual(world.gh.subject(7).labels, []);
  assert.match(job.uploadedLog() ?? "", /Agent signaled completion/);
  assert.equal(existsSync(join(job.home, ".claude/skills/grilling/SKILL.md")), true);
  assert.match(job.exported, /^GH_TOKEN=ghs_1$/m, "the agent gets the installation token");
  assert.match(begin.output, /::add-mask::ghs_1/);
  assert.match(readFileSync(join(job.home, ".claude/CLAUDE.md"), "utf8"), /docs\/agents\/issue-tracker\.md/);
});

test("a PR run works on the PR's own branch", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const job = world.job({ number: 8, claude: { commit: { file: "fix.md", content: "A fix" } } });

  const { run } = await job.all();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(world.filesOn("agent/7"), ["README.md", "branch.txt", "fix.md"]);
  assert.equal(world.filesOn("agent/8"), undefined);
});

test("a run that fails after its agent replied leaves that reply standing: no fallback, no retry", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7, maxIterations: 1, claude: { complete: false, reply: "Half a page." } });

  const { run, end } = await job.all();
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(run.code, 1);
  assert.match(run.output, /never emitted the completion signal/);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7).slice(0, 1), ["Half a page."]);
  assert.equal(world.gh.replies(7).length, 2, "the next run's, not a fallback");
  assert.deepEqual(world.gh.dispatches, []);
  assert.deepEqual(input.reactions, []);
  assert.equal(lastChanges(log), "None.\n", "the reply handled the input");
});

test("every reply of a run carries one tag: the run's id and attempt, its start by GitHub's clock, its task", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.");
  const job = world.job({ number: 7, claude: { reply: "Half a page." } });

  await job.all();

  const [agent, other] = world.gh.tags(7);
  assert.ok(agent);
  assert.equal(other, undefined);
  assert.deepEqual([agent.mark, agent.task, agent.tries], [null, "implement", 1]);
  assert.equal(agent.run, `${job.runId}-1`);
  const [reply] = world.gh.subject(7).comments.filter((c) => c.author === BOT_LOGIN);
  assert.ok(Date.parse(input.updatedAt) < Date.parse(agent.startedAt), "after the input it saw");
  assert.ok(Date.parse(agent.startedAt) < Date.parse(reply?.createdAt ?? ""), "before its reply");
});

test("a re-run is a run of its own: attempt 1's reply isn't its reply", async () => {
  world.gh.addSubject(7, "ticket");
  const first = world.job({ number: 7, claude: { reply: "I opened #9." } });
  await first.all();
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, runId: first.runId, attempt: 2, claude: { promptLog: log } }).all();

  assert.deepEqual(world.gh.replies(7), ["I opened #9.", "I've finished implementing this."]);
  assert.deepEqual(
    world.gh.tags(7).map((tag) => tag.run),
    [`${first.runId}-1`, `${first.runId}-2`],
  );
  assert.match(readFileSync(log, "utf8"), new RegExp(`<!-- asf-reply ${first.runId}-2 `));
});

test("input from just before a run's read, which the read may not have returned, stays unhandled", async () => {
  world.gh.addSubject(7, "ticket");
  await world.job({ number: 7 }).all();
  const [tag] = world.gh.tags(7);
  assert.ok(tag);
  // The tag's start is 5 seconds before the run's read: this comment is 2 seconds before it.
  const late = world.gh.comment(7, "ruben", "Saved as the run read.");
  late.createdAt = late.updatedAt = new Date(Date.parse(tag.startedAt) + 3000).toISOString();
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${late.url}\n`);
});

test("only the tag that ends an App reply counts, and never with a start later than its reply", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.comment(
    7,
    BOT_LOGIN,
    "Quoting a run:\n\n<!-- asf-reply 1-1 2026-11-20T10:00:00.000Z -->\n\nand more.",
  );
  world.gh.comment(7, BOT_LOGIN, "🤖 A reply.\n\n<!-- asf-reply 2-1 2099-01-01T00:00:00.000Z -->");
  const after = world.gh.comment(7, "ruben", "After the reply.");
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${after.url}\n`);
});

test("on a subject without tagged replies, the App's newest comment is the cutoff; legacy ones stay", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.comment(7, "ruben", "From before ASF tagged its replies.");
  const legacy = world.gh.comment(
    7,
    BOT_LOGIN,
    '🤖 ASF replied, quoting <!-- asf-paused --> above its end.\n\n<!-- asf-status {"v":1} -->',
  );
  const body = legacy.body;
  const after = world.gh.comment(7, "ruben", "After it.");
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${after.url}\n`, "only a pause tag at the end is a pause");
  assert.equal(legacy.body, body);
  assert.equal(world.gh.subject(7).comments[1], legacy);
});

test("once a subject has a tag, the legacy cutoff is gone: with only failed runs, nothing is handled", async () => {
  world.gh.addSubject(7, "ticket");
  const old = world.gh.comment(7, "ruben", "From before ASF tagged its replies.");
  world.gh.comment(7, BOT_LOGIN, '🤖 ASF replied.\n\n<!-- asf-status {"v":1} -->');
  const after = world.gh.comment(7, "ruben", "After it.");
  await world.job({ number: 7, maxIterations: 1, try: 3, claude: { complete: false } }).all();
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${old.url}\n- new comment: ${after.url}\n`);
});

test("a run posts a working comment as it begins, and its reply replaces it", async () => {
  world.gh.addSubject(7, "ticket");
  const implement = world.job({ number: 7, claude: { reply: "I opened #9." } });
  const plan = world.job({ number: 7, task: "plan", interruptible: true });

  await implement.begin();
  const building = world.gh.working(7);
  await implement.run();
  await implement.end();
  await plan.begin();
  const thinking = world.gh.working(7);
  await plan.run();
  await plan.end();

  assert.deepEqual(building, [`${implement.runId}-1 Building…`]);
  assert.deepEqual(thinking, [`${plan.runId}-1 Thinking…`]);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), ["I opened #9.", "I've finished planning this."]);
});

test("a failed run's working comment goes, and its last try's fallback says it couldn't finish", async () => {
  world.gh.addSubject(7, "ticket");

  await world.job({ number: 7, maxIterations: 1, claude: { complete: false } }).all();
  const retrying = world.gh.replies(7);
  await world.job({ number: 7, maxIterations: 1, try: 3, claude: { complete: false } }).all();

  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(retrying, [], "a try that will be retried says nothing");
  assert.deepEqual(world.gh.replies(7), [
    "I couldn't finish implementing this after 3 tries. Reply to try again.",
  ]);
});

test("a run that new input stopped deletes its working comment and posts nothing", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, task: "plan", interruptible: true });

  await job.begin();
  world.gh.comment(7, "ruben", "And a footer.");
  await job.cancelRun();
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), []);
});

test("a working comment someone deleted is fine: the run still replies", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7 });

  await job.begin();
  const subject = world.gh.subject(7);
  subject.comments = subject.comments.filter((c) => !c.body.includes("asf-working"));
  await job.run();
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this."]);
});

test("a working comment that fails to post doesn't fail the run", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7 });

  world.gh.failNewComments = true;
  const begin = await job.begin();
  world.gh.failNewComments = false;
  const run = await job.run();
  const end = await job.end();

  assert.deepEqual([begin.code, run.code, end.code], [0, 0, 0], begin.output);
  assert.match(begin.output, /The working comment failed/);
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this."]);
});

test("a working comment left behind isn't a reply: it hands nothing, nor counts as an old reply", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.");
  await world.job({ number: 7 }).begin();
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${input.url}\n`);
});

test("a job cancelled without new input, by hand or at its timeout, replies, uploads its log and removes agent:working", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7 });

  assert.equal((await job.begin()).code, 0);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:working"]);
  const run = await job.cancelRun();
  const end = await job.end();

  assert.equal(run.code, 1);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["I couldn't finish implementing this. Reply to try again."]);
  assert.deepEqual(input.reactions, []);
  assert.notEqual(job.uploadedLog(), undefined);
  assert.deepEqual(world.gh.subject(7).labels, []);
});

test("a run that new input restarted posts nothing and leaves every 👀 for the next run", async () => {
  world.gh.addSubject(7, "ticket");
  const first = world.gh.comment(7, "ruben", "Plan a page.", { eyes: true });
  const job = world.job({ number: 7, task: "plan", interruptible: true });

  await job.begin();
  const second = world.gh.comment(7, "ruben", "And a footer.", { eyes: true });
  await job.cancelRun();
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual([first.reactions, second.reactions], [EYES, EYES]);
});

test("input that arrived or changed during the run keeps its 👀; what the run handled loses it", async () => {
  world.gh.addSubject(7, "ticket");
  const handled = world.gh.comment(7, "ruben", "Plan a page.", { eyes: true });
  const edited = world.gh.comment(7, "ruben", "Make it blue.", { eyes: true });
  const job = world.job({ number: 7, task: "plan", interruptible: true, claude: { reply: "Planned." } });

  await job.begin();
  const late = world.gh.comment(7, "ruben", "And a footer.", { eyes: true });
  world.gh.editComment(edited, "ruben", "Make it green.");
  world.gh.editBody(7, "ruben", { eyes: true });
  await job.run();
  await job.end();

  assert.deepEqual(handled.reactions, []);
  assert.deepEqual([late.reactions, edited.reactions, world.gh.subject(7).reactions], [EYES, EYES, EYES]);
});

test("input that came in during the run is dispatched as one comment response", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7 });

  await job.begin();
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.subject(7).labels, []);
  assert.deepEqual(world.gh.dispatches, [
    {
      repo: "rubenterlingen/asf-demo",
      event_type: "asf",
      client_payload: {
        repo: "rubenterlingen/portfolio",
        number: 7,
        kind: "ticket",
        event: "input-pending",
        action: null,
        actor: BOT_LOGIN,
        label: null,
        comment_id: null,
        review_id: null,
      },
    },
  ]);
});

test("a review on a PR is human input too", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  await world.job({ number: 8 }).all();
  const review = world.gh.review(8, "ruben", "Rename it.", { eyes: true });
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 8, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new review: ${review.url}\n`);
  assert.deepEqual(review.reactions, []);
});

test("an interruptible run sets no agent:working and leaves pending input to the run it waits for", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, task: "comment-response", interruptible: true });
  world.gh.addRun(8001, "implement", 7);

  await job.begin();
  assert.deepEqual(world.gh.subject(7).labels, []);
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  await job.end();

  assert.deepEqual(world.gh.subject(7).labels, ["agent:input-pending"]);
  assert.deepEqual(world.gh.dispatches, []);
});

test("a run that ends after a newer one in its group started leaves the 👀 and the reply to the newer one", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Hello.", { eyes: true });
  const older = world.job({ number: 7, task: "comment-response", interruptible: true });
  const newer = world.job({ number: 7, task: "triage", interruptible: true });

  await older.begin();
  world.gh.comment(7, "ruben", "In between.");
  await newer.begin();
  await older.run();
  const end = await older.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(input.reactions, EYES);
  assert.deepEqual(world.gh.working(7), [`${newer.runId}-1 Thinking…`], "only the newer one's is left");
});

test("a working comment from a run stopped during its begin, before its state, is swept by the next run", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.addRun(8001, "plan", 7, { status: "completed" });
  world.gh.comment(7, BOT_LOGIN, "Thinking…\n\n<!-- asf-working 8001-1 -->");
  const other = world.job({ number: 7, task: "comment-response", interruptible: true });
  await other.begin();

  await world.job({ number: 7 }).all();

  assert.deepEqual(world.gh.working(7), [`${other.runId}-1 Thinking…`], "a run still at work keeps its own");
});

test("a working comment of an earlier attempt whose cleanup never ran is swept by the re-run", async () => {
  world.gh.addSubject(7, "ticket");
  const lost = world.job({ number: 7 });
  await lost.begin();

  const end = (await world.job({ number: 7, runId: lost.runId, attempt: 2 }).all()).end;

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.working(7), []);
});

test("a newer run in the other group, or one that already replied, leaves this run its reply and 👀", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.addSubject(8, "ticket");
  const inputs = [7, 8].map((n) => world.gh.comment(n, "ruben", "Hello.", { eyes: true }));
  const respond = world.job({ number: 7, task: "comment-response", interruptible: true });
  const work = world.job({ number: 7 });
  const older = world.job({ number: 8, task: "plan", interruptible: true });
  const replied = world.job({ number: 8, task: "plan", interruptible: true, claude: { reply: "Planned." } });

  await respond.begin();
  await work.begin();
  await respond.run();
  await respond.end();
  await older.begin();
  await replied.begin();
  await replied.run();
  await older.run();
  await older.end();

  assert.deepEqual(world.gh.replies(7), ["I've finished answering you."], "implement works beside it");
  assert.deepEqual(world.gh.replies(8), ["Planned.", "I've finished planning this."]);
  assert.deepEqual(
    inputs.map((input) => input.reactions),
    [[], []],
  );
});

test("a run that ended on Actions doesn't count as newer", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Hello.", { eyes: true });
  const older = world.job({ number: 7, task: "comment-response", interruptible: true });

  await older.begin();
  world.gh.addRun(Number(older.runId) + 1, "comment-response", 7, { status: "completed" });
  world.gh.addRun(Number(older.runId) + 2, "implement", 8);
  await older.run();
  await older.end();

  assert.deepEqual(world.gh.replies(7), ["I've finished answering you."]);
  assert.deepEqual(input.reactions, []);
});

test("the prompt gets REPO, NUMBER, KIND, the reply tag and the task's own arguments", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log }, promptArgs: { EXTRA: "x" } }).all();

  const [tag] = world.gh.tags(7);
  assert.ok(tag);
  assert.equal(
    readFileSync(log, "utf8"),
    `Work on ticket 7 in rubenterlingen/portfolio. Extra: x.\nReply tag: <!-- asf-reply 9001-1 ${tag.startedAt} task=implement -->\nChanges:\nNone.\n`,
  );
});

test("the prompt's CHANGES lists the human input since the start of the last run that replied", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.roles.set("visitor", "read");
  const edited = world.gh.comment(7, "ruben", "Make it blue.");
  const deleted = world.gh.comment(7, "ruben", "Never mind this.");
  const handled = world.gh.comment(7, "ruben", "Handled already.");
  await world.job({ number: 7 }).all();

  world.gh.editComment(edited, "ruben", "Make it green.");
  world.gh.subject(7).comments.splice(world.gh.subject(7).comments.indexOf(deleted), 1);
  const added = world.gh.comment(7, "ruben", "And add a footer.");
  world.gh.comment(7, "visitor", "Not someone who directs the factory.");
  world.gh.editBody(7, "ruben");
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  const url = "https://github.com/rubenterlingen/portfolio/issues/7";
  assert.equal(
    lastChanges(log),
    [
      `- edited body: ${url}`,
      `- edited comment: ${url}#issuecomment-${String(edited.id)}`,
      `- new comment: ${url}#issuecomment-${String(added.id)}`,
      "",
    ].join("\n"),
    `not ${String(handled.id)}, which the first run handled`,
  );
});

test("an edit to the App's own comment, even by a human, isn't input", async () => {
  world.gh.addSubject(7, "ticket");
  const note = world.gh.comment(7, BOT_LOGIN, "❓ Q1 …");
  await world.job({ number: 7, task: "plan", interruptible: true }).all();
  world.gh.editComment(note, "ruben", "❓ Q1 … yes");
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, task: "plan", interruptible: true, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), "None.\n");
});

test("a run that fails, times out or is cancelled by hand leaves its input unhandled for the next run", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, maxIterations: 1, try: 3, claude: { complete: false, promptLog: log } }).all();
  assert.deepEqual(input.reactions, [], "👀 goes, as the run is over");
  const cancelled = world.job({ number: 7 });
  await cancelled.begin();
  await cancelled.cancelRun();
  await cancelled.end();
  const retry = world.gh.comment(7, "ruben", "Try again.");
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${input.url}\n- new comment: ${retry.url}\n`);
  assert.deepEqual(
    world.gh.tags(7).map((tag) => tag.mark),
    ["failed", "failed", null],
  );
  const next = `${world.dir}/next.txt`;
  await world.job({ number: 7, claude: { promptLog: next } }).all();
  assert.equal(lastChanges(next), "None.\n", "a run that succeeded handled it");
});

test("a run that new input stopped leaves the input it saw unhandled, for the next run's CHANGES", async () => {
  world.gh.addSubject(7, "ticket");
  const first = world.gh.comment(7, "ruben", "Plan a page.");
  const stopped = world.job({ number: 7, task: "plan", interruptible: true });
  await stopped.begin();
  const second = world.gh.comment(7, "ruben", "And a footer.");
  await stopped.cancelRun();
  await stopped.end();
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, task: "plan", interruptible: true, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${first.url}\n- new comment: ${second.url}\n`);
});

test("with ASF's newest reply deleted, the reply before it says what was handled", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.comment(7, "ruben", "Handled by the first run.");
  await world.job({ number: 7 }).all();
  const between = world.gh.comment(7, "ruben", "Handled by the second run, whose reply is gone.");
  await world.job({ number: 7 }).all();
  const subject = world.gh.subject(7);
  subject.comments = subject.comments.filter((c) => c !== subject.comments.at(-1));
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { promptLog: log } }).all();

  assert.equal(lastChanges(log), `- new comment: ${between.url}\n`);
});

test("a task's max-iterations caps how often the agent is asked", async () => {
  world.gh.addSubject(7, "ticket");

  const { run } = await world.job({ number: 7, maxIterations: 1, claude: { complete: false } }).all();

  assert.match(run.output, /never emitted the completion signal \(1 iterations\)/);
});

test("a job that fails in its begin ends without touching the subject", async () => {
  const job = world.job({ number: 99 });

  const { begin, end } = await job.all();

  assert.equal(begin.code, 1);
  assert.match(begin.output, /#99 doesn't exist/);
  assert.equal(end.code, 0, end.output);
  assert.match(end.output, /No log to upload/);
});

test("begin refuses an interruptible that isn't true or false", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, interruptible: "yes" as unknown as boolean });

  const begin = await job.begin();

  assert.equal(begin.code, 1);
  assert.match(begin.output, /ASF_INTERRUPTIBLE must be true or false, not 'yes'/);
  assert.deepEqual(world.gh.subject(7).comments, []);
});

test("begin and the cleanup need no node_modules, so they run before the install and after a failed one", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, uninstalled: true });

  const begin = await job.begin();
  assert.equal(begin.code, 0, begin.output);
  assert.equal(existsSync(join(job.home, ".claude/skills/grilling/SKILL.md")), true);
  assert.match((await job.run()).output, /Cannot find package '@ai-hero\/sandcastle'/, "nothing installed");
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["I couldn't finish implementing this. Reply to try again."]);
  assert.deepEqual(world.gh.subject(7).labels, []);
});

test("the cleanup creates its own token, so it still works once the run's token expired", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7 });

  await job.begin();
  await job.run();
  world.gh.expireTokens();
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this."]);
  assert.deepEqual(world.gh.subject(7).labels, []);
  assert.equal([...world.gh.tokens.values()].includes(true), false, "the cleanup revokes its token");
});

test("past 100 comments, reviews and review comments, all input and the App's replies are found", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const comments = Array.from({ length: 150 }, (_, i) =>
    world.gh.comment(8, "ruben", `Comment ${String(i)}`, { eyes: true }),
  );
  const reviews = Array.from({ length: 101 }, (_, i) => world.gh.review(8, "ruben", `Review ${String(i)}`));
  const last = reviews.at(-1);
  assert.ok(last);
  for (let i = 0; i < 101; i++)
    last.comments.push({ ...world.gh.comment(8, "ruben", "x"), id: 50_000 + i, nodeId: `RC_${String(i)}` });
  world.gh.subject(8).comments.splice(150, 101);
  const lastReviewComment = last.comments.at(-1);
  assert.ok(lastReviewComment);
  lastReviewComment.reactions.push({ content: "EYES", by: BOT_LOGIN });
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 8 }).all();
  await world.job({ number: 8, claude: { promptLog: log } }).all();

  assert.deepEqual(comments.at(-1)?.reactions, []);
  assert.deepEqual(lastReviewComment.reactions, []);
  assert.equal(lastChanges(log), "None.\n", "the first run's reply, on the second page, was found");
});

test("implement runs its own prompt on a ticket, with 5 iterations, as a task that isn't interruptible", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({ number: 7, workflow: "implement", claude: { promptLog: log, complete: false } });

  await job.begin();
  const working = world.gh.subject(7).labels.includes("agent:working");
  const run = await job.run();

  assert.equal(working, !TASKS.implement.interruptible);
  assert.match(run.output, /never emitted the completion signal \(5 iterations\)/);
  const prompt = readFileSync(log, "utf8");
  assert.match(
    prompt,
    /^You're implementing ticket #7 in rubenterlingen\/portfolio, on this run's branch, `agent\/7`/,
  );
  assert.match(prompt, /Human input no run has handled yet:\n\nNone\.\n/);
  assert.match(
    prompt,
    /gh api repos\/rubenterlingen\/portfolio\/pulls\/<number>\/comments/,
    "implement reads its PR",
  );
  assert.match(
    prompt,
    /`gh pr create --head agent\/7 --title "<the ticket's title>" --body-file <file> --label agent --label agent:review`/,
    "one call opens the PR with both labels: agent alone would start triage",
  );
  assert.doesNotMatch(prompt, /planned|needs-human/, "implement builds the ticket in whatever state it is");
  assert.doesNotMatch(prompt, /\{\{/);
});

test("comment response runs its own prompt on a PR, with the input it answers, as an interruptible task", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const comment = world.gh.comment(8, "ruben", "Rename it.");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({
    number: 8,
    workflow: "comment-response",
    claude: { promptLog: log, complete: false },
  });

  await job.begin();
  const working = world.gh.subject(8).labels.includes("agent:working");
  const run = await job.run();

  assert.equal(working, !TASKS["comment-response"].interruptible);
  assert.match(run.output, /never emitted the completion signal \(3 iterations\)/);
  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /^You're answering human input on pr #8 in rubenterlingen\/portfolio/);
  assert.match(
    prompt,
    /a failed review's: its hidden tag at the end reads `failed task=review`.*note `agent:review` for this PR/,
  );
  assert.match(prompt, new RegExp(`- new comment: ${comment.url}\n`));
  assert.match(
    prompt,
    /`gh issue edit 7 --remove-label agent:implement`, then `gh issue edit 7 --add-label agent:implement`/,
  );
  assert.doesNotMatch(prompt, /needs-human/, "a question leaves the subject unstuck");
  assert.doesNotMatch(prompt, /\{\{/);
});

test("plan runs its own prompt on a ticket, with 3 iterations, as an interruptible task", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({ number: 7, workflow: "plan", claude: { promptLog: log, complete: false } });

  await job.begin();
  const working = world.gh.subject(7).labels.includes("agent:working");
  const run = await job.run();

  assert.equal(working, !TASKS.plan.interruptible);
  assert.match(run.output, /never emitted the completion signal \(3 iterations\)/);
  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /^You're grilling ticket #7 in rubenterlingen\/portfolio in its comments/);
  assert.match(prompt, /--remove-label agent:plan --add-label planned/);
  assert.doesNotMatch(prompt, /needs-human/, "a question round leaves the ticket unstuck");
  assert.doesNotMatch(prompt, /\{\{/);
});

test("triage runs its own prompt on a ticket, as an interruptible task that replies before its label", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({ number: 7, workflow: "triage", claude: { promptLog: log, complete: false } });

  await job.begin();
  const working = world.gh.subject(7).labels.includes("agent:working");
  const { code } = await job.run();
  await job.end();

  assert.equal(working, !TASKS.triage.interruptible);
  assert.equal(code, 1);
  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /^You're triaging ticket #7 in rubenterlingen\/portfolio/);
  assert.match(prompt, /`gh issue edit 7 --add-label agent:plan`/);
  // The fake agent doesn't follow the steps, so the re-read before the label is checked as text.
  assert.match(prompt, /Read the labels again.*`gh issue view 7 --json labels`/);
  assert.match(
    prompt,
    /5\. Read the labels once more, right before the label: `gh issue view 7 --json labels`/,
  );
  assert.doesNotMatch(prompt, /needs-human/, "a question leaves the subject unstuck");
  assert.doesNotMatch(prompt, /\{\{/);
});

test("👀 on the subject itself, as for a label that started the task, goes once the run ends", async () => {
  const subject = world.gh.addSubject(7, "ticket");
  subject.reactions.push({ content: "EYES", by: BOT_LOGIN });

  await world.job({ number: 7 }).all();

  assert.deepEqual(subject.reactions, []);
});

test("with ASF_AGENT=copilot a task runs on Copilot CLI, with the same prompt, skills and instructions", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({ number: 7, agent: "copilot", claude: { promptLog: log } });

  const { run, end } = await job.all();

  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.match(readFileSync(log, "utf8"), /^Work on ticket 7 in rubenterlingen\/portfolio\./);
  assert.equal(existsSync(join(job.home, ".agents/skills/grilling/SKILL.md")), true);
  assert.match(
    readFileSync(join(job.home, ".copilot/copilot-instructions.md"), "utf8"),
    /docs\/agents\/issue-tracker\.md/,
  );
});

test("a run that succeeds without a reply gets a short one from the cleanup, in the task's words", async () => {
  world.gh.addSubject(7, "ticket");

  await world.job({ number: 7 }).all();
  await world.job({ number: 7, task: "smoke", interruptible: false }).all();
  await world.job({ number: 7, task: "review", interruptible: true }).all();
  await world.job({ number: 7, task: "lint" }).all();

  assert.deepEqual(world.gh.replies(7), [
    "I've finished implementing this.",
    "I've finished the smoke test.",
    "I've finished reviewing this.",
    "I've finished lint.",
  ]);
});

test("a failed read of the Actions runs still lets the cleanup reply and take its 👀 off", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7 });

  await job.begin();
  await job.run();
  world.gh.failActions = true;
  const end = await job.end();

  assert.equal(end.code, 1, "the failed read fails the step");
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this."]);
  assert.deepEqual(input.reactions, []);
  assert.deepEqual(world.gh.subject(7).labels, []);
});

test("a comment a human edits while the cleanup runs keeps its 👀", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Plan a page.", { eyes: true });
  const job = world.job({ number: 7, task: "plan", interruptible: true, claude: { reply: "Planned." } });

  await job.begin();
  await job.run();
  world.gh.afterNextRead(() => {
    world.gh.editComment(input, "ruben", "Plan a blue page.");
  });
  await job.end();

  assert.deepEqual(input.reactions, EYES);
});

test("a newer run that begins while the cleanup reads keeps its 👀 and its reply", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Plan a page.", { eyes: true });
  const older = world.job({ number: 7, task: "plan", interruptible: true });
  const newer = world.job({ number: 7, task: "plan", interruptible: true });

  await older.begin();
  await older.run();
  world.gh.afterNextRead(async () => {
    world.gh.comment(7, "ruben", "And a footer.", { eyes: true });
    assert.equal((await newer.begin()).code, 0);
  });
  await older.end();

  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(input.reactions, EYES);
});

test("a reply from another run doesn't count as this run's: a work run that says nothing still gets one", async () => {
  world.gh.addSubject(7, "ticket");
  const respond = world.job({
    number: 7,
    task: "comment-response",
    interruptible: true,
    claude: { reply: "Starting the implementation." },
  });
  const implement = world.job({ number: 7 });

  await respond.begin();
  await implement.begin();
  await respond.run();
  await respond.end();
  await implement.run();
  await implement.end();

  assert.deepEqual(world.gh.replies(7), ["Starting the implementation.", "I've finished implementing this."]);
});

test("a job cancelled before the agent started, because new input restarted it, posts nothing and keeps its 👀", async () => {
  world.gh.addSubject(7, "ticket");
  const first = world.gh.comment(7, "ruben", "Plan a page.", { eyes: true });
  const job = world.job({ number: 7, task: "plan", interruptible: true });

  await job.begin();
  world.gh.comment(7, "ruben", "And a footer.", { eyes: true });
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(first.reactions, EYES);
});

test("review runs its own prompt on a PR, as an interruptible task, under a working comment of its own", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const log = `${world.dir}/prompts.txt`;
  const job = world.job({ number: 8, workflow: "review", claude: { promptLog: log, complete: false } });

  await job.begin();
  const working = world.gh.working(8);
  const labels = [...world.gh.subject(8).labels];
  await job.run();
  await job.end();

  assert.deepEqual(working, [`${job.runId}-1 Reviewing…`]);
  assert.deepEqual(labels, [], "interruptible: no agent:working");
  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /^You're reviewing PR #8 in rubenterlingen\/portfolio/);
  assert.match(prompt, /`code-review` skill/);
  assert.match(prompt, /"event": "COMMENT"/);
  assert.match(
    prompt,
    /When GitHub answers 422.*post once more with every inline comment moved into the summary/,
  );
  assert.match(prompt, /gh api repos\/rubenterlingen\/portfolio\/pulls\/8\/reviews/);
  assert.doesNotMatch(prompt, /\{\{/);
});

test("a review the App posts is the run's reply, but answers no input: a comment response still sees it", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const before = world.gh.comment(8, "ruben", "Please look at this.");
  const review = world.job({
    number: 8,
    task: "review",
    interruptible: true,
    claude: {
      review: {
        body: "1 Standards finding.",
        comments: [{ path: "src/a.ts", line: 3, body: "**1 · Standards**: a long name." }],
      },
    },
  });

  await review.all();
  const after = world.gh.comment(8, "ruben", "Fix 1.");
  const log = `${world.dir}/prompts.txt`;
  await world
    .job({ number: 8, task: "comment-response", interruptible: true, claude: { promptLog: log } })
    .all();

  assert.deepEqual(world.gh.appReviews(8), [
    { review: "COMMENT 1 Standards finding.", comments: ["src/a.ts:3 **1 · Standards**: a long name."] },
  ]);
  assert.deepEqual(world.gh.replies(8), ["I've finished answering you."], "no fallback for the review");
  assert.match(
    world.gh.subject(8).reviews[0]?.body ?? "",
    /<!-- asf-reply \S+ \S+ answers-no-input task=review -->$/,
  );
  assert.equal(lastChanges(log), `- new comment: ${before.url}\n- new comment: ${after.url}\n`);
});

test("new input during a review doesn't stop it: a review cancelled by hand still says it couldn't finish", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const job = world.job({ number: 8, task: "review", interruptible: true });

  await job.begin();
  world.gh.comment(8, "ruben", "A question on the side.");
  await job.cancelRun();
  await job.end();

  assert.deepEqual(world.gh.replies(8), ["I couldn't finish reviewing this. Reply to try again."]);
});

test("a review that a new push replaced posts nothing: the newer review replies", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const older = world.job({ number: 8, task: "review", interruptible: true });
  const newer = world.job({ number: 8, task: "review", interruptible: true });

  await older.begin();
  await newer.begin();
  await older.cancelRun();
  await older.end();

  assert.deepEqual(world.gh.replies(8), []);
});

test("triage on a PR hands the open input to a comment response, which still sees it as unanswered", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent");
  const question = world.gh.comment(8, "ruben", "Why this name?");
  const triage = world.job({
    number: 8,
    task: "triage",
    interruptible: true,
    claude: { reply: "I'll answer the open comments.", handoff: true, labels: ["agent:input-pending"] },
  });

  const { end } = await triage.all();
  const log = `${world.dir}/prompts.txt`;
  await world
    .job({ number: 8, task: "comment-response", interruptible: true, claude: { promptLog: log } })
    .all();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(8), ["I'll answer the open comments.", "I've finished answering you."]);
  assert.deepEqual(
    world.gh.dispatches.map((d) => [d.client_payload.event, d.client_payload.number]),
    [["input-pending", 8]],
  );
  assert.deepEqual(world.gh.subject(8).labels, ["agent"]);
  assert.equal(lastChanges(log), `- new comment: ${question.url}\n`);
});

test("triage runs its own prompt on a PR: a comment response through input-pending, a review through agent:review", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const log = `${world.dir}/prompts.txt`;
  world.gh.addRun(8001, "review", 8);
  const job = world.job({ number: 8, workflow: "triage", claude: { promptLog: log, complete: false } });

  await job.all();

  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /at work on this PR when you started: review\. With `review` among them/);
  assert.match(prompt, /^You're triaging pr #8 in rubenterlingen\/portfolio/);
  assert.match(prompt, /Follow the steps for a pr: \*\*On a ticket\*\* or \*\*On a PR\*\*/);
  assert.match(prompt, /`gh issue edit 8 --add-label agent:input-pending`/);
  assert.match(prompt, /`gh issue edit 8 --add-label agent:review`/);
  assert.match(prompt, /end the reply with `<!-- asf-reply \S+ \S+ handoff task=triage -->`/);
  assert.doesNotMatch(prompt, /\{\{/);
});

test("a review leaves the input's 👀 to the comment response that answers it", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const question = world.gh.comment(8, "ruben", "Why this name?", { eyes: true });

  await world
    .job({
      number: 8,
      task: "review",
      interruptible: true,
      claude: { review: { body: "None.", comments: [] } },
    })
    .all();
  const afterReview = [...question.reactions];
  await world
    .job({ number: 8, task: "comment-response", interruptible: true, claude: { reply: "Because." } })
    .all();

  assert.deepEqual(afterReview, EYES);
  assert.deepEqual(question.reactions, []);
});

test("the subject's 👀 stays while another run on it is at work, and goes with the last one", async () => {
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.reactions.push({ content: "EYES", by: BOT_LOGIN });
  const review = world.job({ number: 8, task: "review", interruptible: true });
  const respond = world.job({ number: 8, task: "comment-response", interruptible: true });

  await review.begin();
  await respond.all();
  const whileReviewing = [...pr.reactions];
  await review.run();
  await review.end();

  assert.deepEqual(whileReviewing, EYES, "the review still owns it");
  assert.deepEqual(pr.reactions, []);
});

test("an interruptible run that hands nothing off leaves pending input where it is", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, task: "plan", interruptible: true });

  await job.begin();
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  await job.end();

  assert.deepEqual(world.gh.subject(7).labels, ["agent:input-pending"]);
  assert.deepEqual(world.gh.dispatches, []);
});

test("two runs that end at once send pending input on once", async () => {
  world.gh.addSubject(7, "ticket");
  const implement = world.job({ number: 7 });
  const smoke = world.job({ number: 7, task: "smoke" });

  await implement.begin();
  await smoke.begin();
  world.gh.subject(7).labels.push("agent:input-pending");
  await Promise.all([implement.run(), smoke.run()]);
  await Promise.all([implement.end(), smoke.end()]);

  assert.deepEqual(
    world.gh.dispatches.map((d) => d.client_payload.event),
    ["input-pending"],
  );
});

test("when Actions can't say what runs, triage still hands its input on, and fails the step", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const job = world.job({
    number: 8,
    task: "triage",
    interruptible: true,
    claude: { reply: "I'll answer the open comments.", handoff: true, labels: ["agent:input-pending"] },
  });

  await job.begin();
  await job.run();
  world.gh.failActions = true;
  const end = await job.end();

  assert.equal(end.code, 1);
  assert.deepEqual(
    world.gh.dispatches.map((d) => d.client_payload.event),
    ["input-pending"],
  );
});

test("a run that fails tries again: it posts nothing, keeps its 👀, and asks the router for its next try", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });

  const { end } = await world.job({ number: 7, maxIterations: 1, claude: { complete: false } }).all();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(input.reactions, EYES);
  assert.deepEqual(
    world.gh.dispatches.map((d) => [d.client_payload.event, d.client_payload.task, d.client_payload.try]),
    [["retry", "implement", 2]],
  );
});

test("a run that runs out of its own time tries again too; one cancelled by hand doesn't", async () => {
  world.gh.addSubject(7, "ticket");
  const slow = world.job({ number: 7, task: "plan", interruptible: true, agentMinutes: 0.02 });
  await slow.begin();
  const timedOut = await slow.timeoutRun();
  await slow.end();
  const dispatched = world.gh.dispatches.map((d) => d.client_payload.event);
  const cancelled = world.job({ number: 7, task: "plan", interruptible: true });
  await cancelled.begin();
  await cancelled.cancelRun();
  await cancelled.end();

  assert.equal(timedOut.code, 1);
  assert.deepEqual(dispatched, ["retry"]);
  assert.equal(world.gh.dispatches.length, 1, "no retry for the cancelled run");
  assert.deepEqual(world.gh.replies(7), ["I couldn't finish planning this. Reply to try again."]);
});

test("a retry that can't be sent ends the run as the last try would: the fallback, and no 👀", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  world.gh.failDispatchOf = ["retry"];

  const { end } = await world.job({ number: 7, maxIterations: 1, claude: { complete: false } }).all();

  assert.equal(end.code, 1, "the failed dispatch fails the step");
  assert.deepEqual(world.gh.replies(7), ["I couldn't finish implementing this. Reply to try again."]);
  assert.deepEqual(input.reactions, []);
});

test("a failed run with input pending retries, and leaves the input to the retry's end", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, maxIterations: 1, claude: { complete: false } });

  await job.begin();
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  await job.end();

  assert.deepEqual(
    world.gh.dispatches.map((d) => d.client_payload.event),
    ["retry"],
  );
  assert.deepEqual(world.gh.subject(7).labels, ["agent:input-pending"]);
});

test("pending input whose dispatch fails goes back on the subject, and fails the step", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7 });

  await job.begin();
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  world.gh.failDispatchOf = ["input-pending"];
  const end = await job.end();

  assert.equal(end.code, 1);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:input-pending"]);
});

test("the agent's time limit counts from the job's start, so a slow setup still ends in a retry", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({
    number: 7,
    task: "plan",
    interruptible: true,
    agentMinutes: 1,
    jobStartedAt: Date.now() - 10 * 60_000,
  });

  await job.begin();
  const started = Date.now();
  await job.timeoutRun();
  await job.end();

  assert.ok(Date.now() - started < 20_000, "the limit was already past");
  assert.deepEqual(
    world.gh.dispatches.map((d) => d.client_payload.event),
    ["retry"],
  );
});
