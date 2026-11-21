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

const marker = (body: string | undefined) =>
  JSON.parse(body?.match(/<!-- asf-status (\{.*\}) -->/s)?.[1] ?? "null") as {
    runs: Record<string, number>;
    current: unknown;
  };

test("a ticket run works on agent/<n>, ends with the agent's reply and takes its 👀 off the input", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({
    number: 7,
    claude: { commit: { file: "page.md", content: "A page" }, reply: "🤖 ASF opened #9." },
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

  const intro = world.gh.introComment(7);
  assert.deepEqual(marker(intro?.body).runs, { implement: 1 });
  assert.equal(marker(intro?.body).current, null);
  assert.deepEqual(world.gh.replies(7), ["🤖 ASF opened #9."], "the agent replied, so the cleanup doesn't");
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

test("without the completion signal the run fails, replies that it couldn't finish, and takes its 👀 off", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7, maxIterations: 1, claude: { complete: false, reply: "Half a page." } });

  const { run, end } = await job.all();

  assert.equal(run.code, 1);
  assert.match(run.output, /never emitted the completion signal/);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), [
    "Half a page.",
    "🤖 ASF couldn't finish implementing. Reply to try again.",
  ]);
  assert.deepEqual(input.reactions, []);
  assert.deepEqual(world.gh.subject(7).labels, []);
});

test("a run cancelled without new input, as by a timeout, replies, uploads its log and removes agent:working", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7 });

  assert.equal((await job.begin()).code, 0);
  assert.deepEqual(world.gh.subject(7).labels, ["agent:working"]);
  const run = await job.cancelRun();
  const end = await job.end();

  assert.equal(run.code, 1);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["🤖 ASF couldn't finish implementing. Reply to try again."]);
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
  assert.deepEqual(
    [first.reactions, second.reactions],
    [[{ content: "EYES", by: BOT_LOGIN }], [{ content: "EYES", by: BOT_LOGIN }]],
  );
  assert.equal(marker(world.gh.introComment(7)?.body).current, null);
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

  const eyes = [{ content: "EYES", by: BOT_LOGIN }];
  assert.deepEqual(handled.reactions, []);
  assert.deepEqual([late.reactions, edited.reactions, world.gh.subject(7).reactions], [eyes, eyes, eyes]);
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

test("runs add up per task until human input resets them", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.roles.set("visitor", "read");
  const runs = async (task = "implement") => {
    await world.job({ number: 7, task }).all();
    return marker(world.gh.introComment(7)?.body).runs;
  };

  assert.deepEqual(await runs(), { implement: 1 });
  assert.deepEqual(await runs("review"), { implement: 1, review: 1 });
  world.gh.comment(7, "visitor", "Not someone who directs the factory.");
  world.gh.editBody(7, BOT_LOGIN);
  assert.deepEqual(await runs(), { implement: 2, review: 1 });

  const comment = world.gh.comment(7, "ruben", "A new comment.");
  assert.deepEqual(await runs(), { implement: 1 });
  comment.updatedAt = world.gh.now();
  assert.deepEqual(await runs("review"), { review: 1 });
  world.gh.subject(7).comments.splice(world.gh.subject(7).comments.indexOf(comment), 1);
  assert.deepEqual(await runs(), { implement: 1 });
  world.gh.editBody(7, "ruben", { eyes: true });
  assert.deepEqual(await runs(), { implement: 1 });
  assert.deepEqual(world.gh.subject(7).reactions, []);
});

test("a review on a PR is human input too", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  await world.job({ number: 8 }).all();
  const review = world.gh.review(8, "ruben", "Rename it.", { eyes: true });

  await world.job({ number: 8 }).all();

  assert.deepEqual(marker(world.gh.introComment(8)?.body).runs, { implement: 1 });
  assert.deepEqual(review.reactions, []);
});

test("an interruptible run sets no agent:working and leaves pending input to the router", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, task: "plan", interruptible: true });

  await job.begin();
  assert.deepEqual(world.gh.subject(7).labels, []);
  world.gh.subject(7).labels.push("agent:input-pending");
  await job.run();
  await job.end();

  assert.deepEqual(world.gh.subject(7).labels, ["agent:input-pending"]);
  assert.deepEqual(world.gh.dispatches, []);
});

test("a run that ends after a newer one started leaves the marker, the 👀 and the reply to the newer one", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Hello.", { eyes: true });
  const older = world.job({ number: 7, task: "respond", interruptible: true });
  const newer = world.job({ number: 7 });

  await older.begin();
  world.gh.comment(7, "ruben", "In between.");
  await newer.begin();
  await older.run();
  const end = await older.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(input.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
  assert.deepEqual(marker(world.gh.introComment(7)?.body).current, {
    task: "implement",
    runId: newer.runId,
  });
});

test("the prompt gets REPO, NUMBER, KIND and the task's own arguments", async () => {
  world.gh.addSubject(7, "ticket");
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log }, promptArgs: { EXTRA: "x" } }).all();

  assert.equal(
    readFileSync(log, "utf8"),
    "Work on ticket 7 in rubenterlingen/portfolio. Extra: x.\nReply tag: <!-- asf-reply 9001 -->\nChanges:\nNone.\n",
  );
});

test("the prompt's CHANGES lists the human input since the last successful run", async () => {
  world.gh.addSubject(7, "ticket");
  world.gh.roles.set("visitor", "read");
  const edited = world.gh.comment(7, "ruben", "Make it blue.");
  const deleted = world.gh.comment(7, "ruben", "Never mind this.");
  await world.job({ number: 7 }).all();
  await world.job({ number: 7, claude: { complete: false } }).all();

  edited.updatedAt = world.gh.now();
  world.gh.subject(7).comments.splice(world.gh.subject(7).comments.indexOf(deleted), 1);
  const added = world.gh.comment(7, "ruben", "And add a footer.");
  world.gh.comment(7, "visitor", "Not someone who directs the factory.");
  world.gh.editBody(7, "ruben");
  const log = `${world.dir}/prompts.txt`;
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  const url = "https://github.com/rubenterlingen/portfolio/issues/7";
  assert.equal(
    readFileSync(log, "utf8").split("Changes:\n")[1],
    [
      `- edited body: ${url}`,
      `- edited comment: ${url}#issuecomment-${String(edited.id)}`,
      `- new comment: ${url}#issuecomment-${String(added.id)}`,
      `- deleted comment: ${String(deleted.id)}`,
      "",
    ].join("\n"),
  );
});

test("a task's max-iterations caps how often the agent is asked", async () => {
  world.gh.addSubject(7, "ticket");

  const { run } = await world.job({ number: 7, maxIterations: 1, claude: { complete: false } }).all();

  assert.match(run.output, /never emitted the completion signal \(1 iterations\)/);
});

test("a job that fails before the intro comment ends without touching the subject", async () => {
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
  assert.equal(world.gh.introComment(7), undefined);
});

test("input a failed run picked up is in CHANGES again for the next run, which handles it", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, claude: { complete: false } }).all();
  await world.job({ number: 7, claude: { promptLog: log } }).all();
  await world.job({ number: 7, claude: { promptLog: log } }).all();

  const prompts = readFileSync(log, "utf8");
  assert.match(prompts, new RegExp(`- new comment: ${input.url}\n`));
  assert.match(prompts, /None\./, "the run after the success has nothing new");
  assert.deepEqual(input.reactions, []);
  assert.deepEqual(marker(world.gh.introComment(7)?.body).runs, { implement: 3 });
});

test("begin and the cleanup need no node_modules, so they run before the install and after a failed one", async () => {
  world.gh.addSubject(7, "ticket");
  const job = world.job({ number: 7, uninstalled: true });

  const begin = await job.begin();
  assert.equal(begin.code, 0, begin.output);
  assert.match(world.gh.introComment(7)?.body ?? "", /^🤖 ASF is following this ticket\./);
  assert.equal(existsSync(join(job.home, ".claude/skills/grilling/SKILL.md")), true);
  assert.match((await job.run()).output, /Cannot find package '@ai-hero\/sandcastle'/, "nothing installed");
  const end = await job.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["🤖 ASF couldn't finish implementing. Reply to try again."]);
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
  assert.equal(marker(world.gh.introComment(7)?.body).current, null);
  assert.deepEqual(world.gh.subject(7).labels, []);
  assert.equal([...world.gh.tokens.values()].includes(true), false, "the cleanup revokes its token");
});

test("past 100 comments, reviews and review comments, all input and the one intro comment are found", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  await world.job({ number: 8 }).all();
  const comments = Array.from({ length: 150 }, (_, i) =>
    world.gh.comment(8, "ruben", `Comment ${String(i)}`, { eyes: true }),
  );
  const reviews = Array.from({ length: 101 }, (_, i) => world.gh.review(8, "ruben", `Review ${String(i)}`));
  const last = reviews.at(-1);
  assert.ok(last);
  for (let i = 0; i < 101; i++)
    last.comments.push({ ...world.gh.comment(8, "ruben", "x"), id: 50_000 + i, nodeId: `RC_${String(i)}` });
  world.gh.subject(8).comments.splice(1, 101);
  const lastReviewComment = last.comments.at(-1);
  assert.ok(lastReviewComment);
  lastReviewComment.reactions.push({ content: "EYES", by: BOT_LOGIN });

  await world.job({ number: 8 }).all();

  const intros = world.gh.subject(8).comments.filter((c) => c.body.includes("asf-status"));
  assert.equal(intros.length, 1);
  assert.deepEqual(marker(intros[0]?.body).runs, { implement: 1 });
  assert.deepEqual(comments.at(-1)?.reactions, []);
  assert.deepEqual(lastReviewComment.reactions, []);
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
  assert.match(prompt, /Human input since the last successful run:\n\nNone\.\n/);
  assert.match(
    prompt,
    /gh api repos\/rubenterlingen\/portfolio\/pulls\/<number>\/comments/,
    "implement reads its PR",
  );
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
  assert.match(prompt, new RegExp(`- new comment: ${comment.url}\n`));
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
  assert.doesNotMatch(prompt, /\{\{/);
});

test("👀 on the subject itself, as for a label that started the task, goes once the run ends", async () => {
  const subject = world.gh.addSubject(7, "ticket");
  subject.reactions.push({ content: "EYES", by: BOT_LOGIN });

  await world.job({ number: 7 }).all();

  assert.deepEqual(subject.reactions, []);
});

test("an App comment with 👍 Agree ticked by a human is input: in CHANGES, and the run count resets", async () => {
  world.gh.addSubject(7, "ticket");
  const question = world.gh.comment(7, BOT_LOGIN, "❓ Q1 …\n\n- [ ] 👍 Agree with all recommendations");
  await world.job({ number: 7, task: "plan" }).all();
  world.gh.editComment(question, "ruben", question.body.replace("- [ ]", "- [x]"));
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 7, task: "plan", claude: { promptLog: log } }).all();

  assert.match(readFileSync(log, "utf8"), new RegExp(`- new comment: ${question.url}\n`));
  assert.deepEqual(marker(world.gh.introComment(7)?.body).runs, { plan: 1 });

  world.gh.editComment(question, "ruben", question.body.replace("- [x]", "- [ ]"));
  await world.job({ number: 7, task: "plan", claude: { promptLog: log } }).all();
  assert.match(
    readFileSync(log, "utf8"),
    new RegExp(`- edited comment: ${question.url}\n`),
    "unticking is an edit",
  );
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
  assert.equal(marker(world.gh.introComment(7)?.body).current, null);
});

const INTRO = {
  ticket:
    "🤖 ASF is following this ticket. It reacts with 👀 while it works on something you wrote, and replies when it's done.",
  pr: "🤖 ASF is following this PR. It reacts with 👀 while it works on something you wrote, and replies when it's done.",
};

test("the intro comment is posted once, stays where it is, and only its marker changes", async () => {
  world.gh.addSubject(7, "ticket");
  await world.job({ number: 7 }).all();
  const intro = world.gh.introComment(7);
  assert.ok(intro);
  assert.equal(intro.body.split("\n\n<!-- asf-status ")[0], INTRO.ticket);

  world.gh.comment(7, "ruben", "One more thing.");
  await world.job({ number: 7, task: "comment-response", interruptible: true }).all();

  const intros = world.gh.subject(7).comments.filter((c) => c.body.includes("asf-status"));
  assert.deepEqual(
    intros.map((c) => c.id),
    [intro.id],
    "one intro comment, never moved",
  );
  assert.equal(world.gh.subject(7).comments[0]?.id, intro.id, "first, above the newer comments");
  assert.equal(intro.body.split("\n\n<!-- asf-status ")[0], INTRO.ticket);
  assert.deepEqual(marker(intro.body).runs, { "comment-response": 1 });
});

test("on a PR the intro comment says this PR", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");

  await world.job({ number: 8 }).all();

  assert.equal(world.gh.introComment(8)?.body.split("\n\n<!-- asf-status ")[0], INTRO.pr);
});

test("a legacy status comment stays where it is, and gets the intro text with its marker kept", async () => {
  world.gh.addSubject(7, "ticket");
  const old = world.gh.comment(
    7,
    BOT_LOGIN,
    '🤖 ASF replied.\n\n<!-- asf-status {"v":1,"input":{"body":null,"comments":{},"reviews":{},"reviewComments":{}},"handled":{"body":null,"comments":{},"reviews":{},"reviewComments":{}},"current":null,"started":null,"runs":{"plan":2}} -->',
  );
  const later = world.gh.comment(7, "someone", "A later comment.");

  await world.job({ number: 7, task: "plan", interruptible: true }).all();

  assert.deepEqual(
    world.gh
      .subject(7)
      .comments.slice(0, 2)
      .map((c) => c.id),
    [old.id, later.id],
    "not moved below the later comment",
  );
  assert.equal(world.gh.introComment(7)?.id, old.id);
  assert.equal(old.body.split("\n\n<!-- asf-status ")[0], INTRO.ticket);
  assert.deepEqual(marker(old.body).runs, { plan: 3 });
});

test("a run that succeeds without a reply gets a short one from the cleanup, in the task's words", async () => {
  world.gh.addSubject(7, "ticket");

  await world.job({ number: 7 }).all();
  await world.job({ number: 7, task: "smoke", interruptible: false }).all();
  await world.job({ number: 7, task: "review" }).all();

  assert.deepEqual(world.gh.replies(7), [
    "🤖 ASF finished implementing.",
    "🤖 ASF finished the smoke test.",
    "🤖 ASF finished review.",
  ]);
});

test("a failed marker write still lets the cleanup reply and take its 👀 off", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Please add a page.", { eyes: true });
  const job = world.job({ number: 7 });

  await job.begin();
  await job.run();
  world.gh.failCommentEdits = true;
  const end = await job.end();

  assert.equal(end.code, 1, "the failed write fails the step");
  assert.deepEqual(world.gh.replies(7), ["🤖 ASF finished implementing."]);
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

  assert.deepEqual(input.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
});

test("a newer run that begins while the cleanup reads keeps its marker, its 👀 and its reply", async () => {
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

  assert.deepEqual(marker(world.gh.introComment(7)?.body).current, { task: "plan", runId: newer.runId });
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(input.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
});

test("with its intro comment deleted, a run that a newer one took over still leaves it all to that one", async () => {
  world.gh.addSubject(7, "ticket");
  const input = world.gh.comment(7, "ruben", "Hello.", { eyes: true });
  const older = world.job({ number: 7, task: "respond", interruptible: true });
  const newer = world.job({ number: 7 });

  await older.begin();
  const subject = world.gh.subject(7);
  subject.comments = subject.comments.filter((c) => !c.body.includes("asf-status"));
  world.gh.comment(7, "ruben", "In between.");
  await newer.begin();
  await older.run();
  const end = await older.end();

  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), []);
  assert.deepEqual(input.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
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

  assert.deepEqual(world.gh.replies(7), ["Starting the implementation.", "🤖 ASF finished implementing."]);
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
  assert.deepEqual(first.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
});
