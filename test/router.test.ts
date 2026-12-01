// The routing step: the event a run starts on picks the run's first task, or the run does nothing.
// In process, against the fake GitHub, as a run's begin routes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { workingBody } from "../lib/reply.ts";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { REPO, World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** The first step a routed event picked, as `<task> #<key>`, or the router's line when it picked none. */
const first = async (payload: Parameters<World["route"]>[0]) => {
  const exit = await world.route(payload);
  assert.equal(exit.code, 0, exit.output);
  const step = exit.routed?.step;
  return step ? `${step.task} #${step.subject.key}` : exit.output.trim();
};

/** Factory PR #8, from `agent/7`, with `labels`. */
const pr = (...labels: string[]) => {
  const subject = world.gh.addSubject(8, "pr", "agent/7");
  subject.labels.push(...labels);
  return subject;
};

test("on a ticket, agent or agent:plan starts plan, agent:implement starts implement, and input goes to plan", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");

  assert.equal(await first({ number: 7, event: "issues", action: "labeled", label: "agent" }), "plan #7");
  assert.equal(
    await first({ number: 7, event: "issues", action: "labeled", label: "agent:plan" }),
    "plan #7",
  );
  assert.equal(
    await first({ number: 7, event: "issues", action: "labeled", label: "agent:implement" }),
    "implement #7",
  );
  const comment = world.gh.comment(7, "ruben", "Blue, please.");
  assert.equal(await first({ number: 7, comment_id: comment.id }), "plan #7");
});

test("agent next to a task label starts nothing: the label's own event starts its task", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:plan");

  assert.match(
    await first({ number: 7, event: "issues", action: "labeled", label: "agent" }),
    /Ignored: no route for issues labeled on .*#7/,
  );
});

test("agent the App adds starts nothing: a retro ticket waits for a person", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "retro");

  assert.match(
    await first({ number: 7, event: "issues", action: "labeled", label: "agent", actor: BOT_LOGIN }),
    /Ignored: no route/,
  );
});

test("on a PR the event picks the task: opened, a push, agent or agent:review a review, input a comment response", async () => {
  pr("agent");

  for (const event of [
    { event: "pull_request", action: "opened" },
    { event: "pull_request", action: "synchronize" },
    { event: "pull_request", action: "labeled", label: "agent" },
    { event: "pull_request", action: "labeled", label: "agent:review" },
  ]) {
    assert.equal(await first({ number: 8, ...event }), "review #8", event.action);
  }
  const review = world.gh.review(8, "ruben", "Rename it.");
  assert.equal(
    await first({ number: 8, event: "pull_request_review", action: "submitted" }),
    "comment-response #8",
    `review ${String(review.id)}`,
  );
  const reply = world.gh.reviewComment(8, "ruben", "Why?");
  assert.equal(
    await first({ number: 8, event: "pull_request_review_comment", comment_id: reply.id }),
    "comment-response #8",
  );
});

test("a person's PR without agent gets nothing, unless its input mentions the factory", async () => {
  world.gh.addSubject(8, "pr", "feature");

  const opened = await first({ number: 8, event: "pull_request", action: "opened" });
  const plain = await first({ number: 8, comment_id: world.gh.comment(8, "ruben", "Looks odd.").id });
  const slug = BOT_LOGIN.replace("[bot]", "");
  const mentioned = await first({
    number: 8,
    comment_id: world.gh.comment(8, "ruben", `@${slug} why is this odd?`).id,
  });

  assert.match(opened, /Ignored: .*#8 isn't a factory ticket or PR/);
  assert.match(plain, /Ignored: .*#8 isn't a factory ticket or PR/);
  assert.equal(mentioned, "comment-response #8");
});

test("events that aren't for the factory start no run", async () => {
  world.gh.roles.set("visitor", "read");
  world.gh.addSubject(1, "ticket").state = "CLOSED";
  world.gh.addSubject(2, "ticket");
  world.gh.addSubject(3, "ticket").labels.push("agent");
  world.gh.addSubject(4, "ticket").labels.push("agent");

  assert.match(await first({ number: 1 }), /Ignored: .*#1 is closed/);
  assert.match(await first({ number: 2 }), /Ignored: .*#2 isn't a factory ticket or PR/);
  assert.match(await first({ number: 3, actor: BOT_LOGIN }), /Ignored: the App's own issue_comment/);
  assert.match(await first({ number: 4, actor: "visitor" }), /Ignored: visitor doesn't direct the factory/);
  assert.match(
    await first({ number: 4, event: "issues", action: "unlabeled", label: "agent" }),
    /Ignored: no route for issues unlabeled/,
  );
});

test("input an earlier run answered starts nothing, as at a task boundary of the run before", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Blue.");
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);

  assert.match(
    await first({ number: 7, comment_id: comment.id }),
    /Ignored: the input on .*#7 is answered already/,
  );
});

test("an event without a route still starts the input task for unanswered input, as when a newer run took a waiting one's place", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.comment(7, "ruben", "Blue.");

  assert.equal(await first({ number: 7, event: "issues", action: "labeled", label: "bug" }), "plan #7");
});

test("a PR run on agent/<key> while its ticket has a run at work, as Actions lists it, posts nothing, and marks the input seen with 👀", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  pr("agent");
  // Working or listening after its tasks: no label says so, the host does.
  const ticketRun = world.gh.runAtWork("7");
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");
  const reply = world.gh.reviewComment(8, "ruben", "And this?");
  const writes = world.gh.writes.length;

  const onComment = await first({ number: 8, comment_id: comment.id });
  const onThread = await first({ number: 8, event: "pull_request_review_comment", comment_id: reply.id });
  const onReview = await first({ number: 8, event: "pull_request_review", action: "submitted" });

  for (const line of [onComment, onThread, onReview]) {
    assert.match(line, /Ignored: .*#8's ticket 7 has a run at work, which answers this PR's input/);
  }
  assert.deepEqual(
    world.gh.reactions.map((r) => [r.id, r.review, r.content, r.by]),
    [
      [comment.id, false, "eyes", BOT_LOGIN],
      [reply.id, true, "eyes", BOT_LOGIN],
    ],
    "a review has no reactions on GitHub: it gets none",
  );
  assert.deepEqual(world.gh.writes.slice(writes), [], "no comment, no label");
  ticketRun.status = "completed";
  assert.equal(await first({ number: 8, comment_id: comment.id }), "comment-response #8");
});

test("a ticket's agent:working label alone doesn't hold its PR's run back, nor a run at work on another subject", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:working");
  pr("agent");
  world.gh.runAtWork("70");
  world.gh.runAtWork("8").status = "completed";
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");

  assert.equal(await first({ number: 8, comment_id: comment.id }), "comment-response #8");
});

test("a run at work on #42 isn't one on #4: the PR of ticket 4 goes on", async () => {
  world.gh.addSubject(4, "ticket").labels.push("agent");
  world.gh.addSubject(8, "pr", "agent/4").labels.push("agent");
  world.gh.runAtWork("42");
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");

  assert.equal(await first({ number: 8, comment_id: comment.id }), "comment-response #8");
});

test("a ticket's run that waits its turn, queued or pending, counts as one at work: its PR's run steps aside", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  pr("agent");
  const ticketRun = world.gh.runAtWork("7");
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");

  for (const status of ["queued", "pending"] as const) {
    ticketRun.status = status;
    assert.match(await first({ number: 8, comment_id: comment.id }), /ticket 7 has a run at work/, status);
  }
});

test("a run named for another subject whose run job was routed to the ticket counts as the ticket's, by its job's name", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  pr("agent");
  // A run started on #9's event, whose route put its run on ticket 7.
  world.gh.runAtWork("9").jobName = `factory / factory · ${REPO}#7 · run`;
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");

  assert.match(await first({ number: 8, comment_id: comment.id }), /ticket 7 has a run at work/);
});

test("when Actions can't say whether the ticket has a run at work, the PR's run goes on", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  pr("agent");
  world.gh.runAtWork("7");
  world.gh.failRunsListing = true;
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");

  assert.equal(await first({ number: 8, comment_id: comment.id }), "comment-response #8");
});

test("needs-human holds back the App's events; a human's input or push lifts it", async () => {
  pr("agent", "needs-human");

  assert.match(
    await first({ number: 8, event: "pull_request", action: "synchronize", actor: BOT_LOGIN }),
    /waits for a human \(needs-human\)/,
  );
  assert.equal(await first({ number: 8, event: "pull_request", action: "synchronize" }), "review #8");
  assert.deepEqual(world.gh.subject(8).labels, ["agent"]);
});

test("a human's edit to the App's comment isn't input; an edit to their own is", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent:plan");
  const question = world.gh.comment(7, BOT_LOGIN, "❓ Q1 …");
  const answer = world.gh.comment(7, "ruben", "Blue.");

  world.gh.editComment(question, "ruben", "❓ Q1 … yes");
  world.gh.editComment(answer, "ruben", "Green.");

  assert.match(
    await first({ number: 7, action: "edited", comment_id: question.id }),
    /Ignored: comment \d+ on .*#7 isn't human input/,
  );
  assert.equal(await first({ number: 7, action: "edited", comment_id: answer.id }), "plan #7");
});

test("a deleted comment isn't input", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");

  assert.match(
    await first({ number: 7, action: "deleted", comment_id: 1 }),
    /Ignored: no route for .* deleted/,
  );
});

test("a resume starts at the first step of its earlier try's checklist that isn't done, on that step's subject", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:review");
  const comment = world.gh.comment(
    7,
    BOT_LOGIN,
    workingBody("Trying again…", "8001", {
      task: "review",
      checklist: {
        steps: [
          { task: "plan", key: "7" },
          { task: "implement", key: "7" },
          { task: "review", key: "8" },
        ],
        done: 2,
      },
    }),
  );

  const exit = await world.route({ number: 7, event: "resume", action: null });

  assert.deepEqual(
    [exit.routed?.step, exit.routed?.resumes?.commentId],
    [
      { task: "review", subject: { repo: { owner: "rubenterlingen", name: "portfolio" }, key: "8" } },
      comment.id,
    ],
  );
});

test("a resume without a checklist starts the task its label shows, or the subject's unanswered input", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:implement");
  world.gh.addSubject(9, "ticket").labels.push("agent");
  world.gh.comment(9, "ruben", "Blue.");
  world.gh.addSubject(10, "ticket").labels.push("agent");

  assert.equal(await first({ number: 7, event: "resume", action: null }), "implement #7");
  assert.equal(await first({ number: 9, event: "resume", action: null }), "plan #9");
  assert.match(await first({ number: 10, event: "resume", action: null }), /Ignored: nothing to resume/);
});

test("a malformed event fails the routing step, naming what's wrong", async () => {
  const exit = await world.route({ number: 7, kind: "issue" as "ticket" });

  assert.equal(exit.code, 1);
  assert.match(exit.output, /kind must be ticket or pr, not 'issue'/);
});
