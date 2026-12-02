// The routing step: the subject's state picks the run's first task, or the run does nothing; the
// trigger only names the subject, and who caused it. In process, against the fake GitHub, as a
// run's begin routes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { workingBody } from "../lib/reply.ts";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** The first step a routed trigger picked, as `<task> #<key>`, or the router's line when it picked none. */
const first = async (payload: Parameters<World["route"]>[0], queue?: string) => {
  const exit = await world.route(payload, queue);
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

test("on a ticket, agent the factory never answered starts plan, a task label its task, and input plan", async () => {
  const ticket = world.gh.addSubject(7, "ticket");
  ticket.labels.push("agent");
  const labeled = { number: 7, event: "issues", action: "labeled", label: "agent" };

  assert.equal(await first(labeled), "plan #7");
  ticket.labels.push("agent:implement");
  assert.equal(await first(labeled), "implement #7", "by the label, whichever trigger");
  ticket.labels = ["agent", "agent:plan"];
  assert.equal(await first({ number: 7, event: "issues", action: "unlabeled", label: "bug" }), "plan #7");
  ticket.labels = ["agent"];
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);
  assert.match(
    await first(labeled),
    /Ignored: nothing to do on .*#7/,
    "answered once, agent alone asks nothing",
  );
  const comment = world.gh.comment(7, "ruben", "Blue, please.");
  assert.equal(await first({ number: 7, comment_id: comment.id }), "plan #7");
});

test("a waiting run that a newer one replaced loses nothing: the newer run reads the label the older came for", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:implement");
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);

  // The run for agent:implement waited, and a run for an edit of the title took its place.
  assert.equal(await first({ number: 7, event: "issues", action: "edited" }), "implement #7");
});

test("agent the App adds starts nothing: a retro ticket waits for a person", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "retro");

  assert.match(
    await first({ number: 7, event: "issues", action: "labeled", label: "agent" }),
    /Ignored: nothing to do/,
  );
});

test("on a PR the state picks the task: a review while it has none from the factory or its head moved, input plan", async () => {
  const subject = pr("agent");

  assert.equal(await first({ number: 8, event: "pull_request", action: "opened" }), "review #8");
  world.gh.review(8, BOT_LOGIN, "Looks right.").commit = subject.headOid;
  assert.match(
    await first({ number: 8, event: "pull_request", action: "labeled", label: "agent" }),
    /Ignored: nothing to do on .*#8/,
    "reviewed at its head",
  );
  subject.headOid = "head8-2";
  assert.equal(await first({ number: 8, event: "pull_request", action: "synchronize" }), "review #8");
  world.gh.review(8, BOT_LOGIN, "Still right.").commit = subject.headOid;
  subject.labels.push("agent:review");
  assert.equal(await first({ number: 8, event: "pull_request", action: "edited" }), "review #8", "its label");
  subject.labels.pop();
  const review = world.gh.review(8, "ruben", "Rename it.");
  assert.equal(
    await first({ number: 8, event: "pull_request_review", action: "submitted" }),
    "plan #8",
    `review ${String(review.id)}`,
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
  assert.equal(mentioned, "plan #8");
});

test("events that aren't for the factory start no run", async () => {
  world.gh.roles.set("visitor", "read");
  world.gh.addSubject(1, "ticket").state = "CLOSED";
  world.gh.addSubject(2, "ticket");
  world.gh.addSubject(3, "ticket").labels.push("agent");
  world.gh.addSubject(4, "ticket").labels.push("agent");
  world.gh.comment(4, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);

  assert.match(await first({ number: 1 }), /Ignored: .*#1 is closed/);
  assert.match(await first({ number: 2 }), /Ignored: .*#2 isn't a factory ticket or PR/);
  assert.match(await first({ number: 3, actor: BOT_LOGIN }), /Ignored: the App's own issue_comment/);
  assert.match(await first({ number: 4, actor: "visitor" }), /Ignored: visitor doesn't direct the factory/);
  assert.match(
    await first({ number: 4, event: "issues", action: "unlabeled", label: "agent" }),
    /Ignored: nothing to do on .*#4/,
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

test("any trigger starts the input task for unanswered input, as when a newer run took a waiting one's place", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.comment(7, "ruben", "Blue.");

  assert.equal(await first({ number: 7, event: "issues", action: "labeled", label: "bug" }), "plan #7");
});

test("a run that waited in another queue than its subject's starts a run in that one, and nothing else", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);
  pr("agent");
  world.gh.addSubject(9, "pr", "feature").labels.push("agent");
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");
  const writes = world.gh.writes.length;

  // A comment on a PR doesn't say the PR's head: its caller put the run in pr-8.
  const exit = await world.route({ number: 8, comment_id: comment.id }, "pr-8");

  assert.equal(exit.routed?.requeue, "agent/7");
  assert.equal(exit.routed.step, undefined);
  assert.deepEqual(world.gh.writes.slice(writes), [], "no comment, no label");
  assert.equal(await first({ number: 8, comment_id: comment.id }, "agent/7"), "plan #8");
  assert.equal(await first({ number: 9, event: "pull_request", action: "opened" }, "pr-9"), "review #9");
  assert.equal(
    await first({ number: 7, event: "issues", action: "labeled" }, "agent/7"),
    "plan #8",
    "the ticket's run does its PR's work",
  );
});

test("a run routes for its whole queue: a ticket's failed checklist comes before the PR push whose run replaced its retry", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:working");
  pr("agent");
  const trying = world.gh.comment(
    7,
    BOT_LOGIN,
    workingBody("Something went wrong: I'm trying again…", "8001", {
      task: "implement",
      checklist: {
        steps: [
          { task: "plan", key: "7" },
          { task: "implement", key: "7", end: "failed" },
        ],
        done: 1,
      },
    }),
  );

  // Try 2 waited in agent/7, and a person's push to #8 took its place.
  const exit = await world.route({ number: 8, event: "pull_request", action: "synchronize" }, "agent/7");

  assert.deepEqual(
    [
      exit.routed?.subject?.key,
      exit.routed?.step?.task,
      exit.routed?.step?.subject.key,
      exit.routed?.resumes?.commentId,
    ],
    ["7", "implement", "7", trying.id],
  );
});

test("after the ticket's own work, a queue's run picks its PRs' work: a push to the PR gets its review", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);
  pr("agent");
  world.gh.comment(7, "ruben", "Blue, please.");

  const ticketFirst = await world.route(
    { number: 8, event: "pull_request", action: "synchronize" },
    "agent/7",
  );
  world.gh.comment(7, BOT_LOGIN, `Blue.\n\n<!-- factory-reply 8002-1 ${world.gh.now()} task=plan -->`);
  const thenPr = await world.route({ number: 7, event: "issues", action: "edited" }, "agent/7");

  assert.deepEqual([ticketFirst.routed?.subject?.key, ticketFirst.routed?.step?.task], ["7", "plan"]);
  assert.deepEqual(
    [thenPr.routed?.subject?.key, thenPr.routed?.step?.task, thenPr.routed?.step?.subject.key],
    ["8", "review", "8"],
  );
});

test("a PR is the factory's when the App opened it from agent/<key>: a person's PR from agent/fix-typo is theirs, and one from a -wip branch gets no run", async () => {
  const typo = world.gh.addSubject(8, "pr", "agent/fix-typo");
  typo.author = "ruben";
  const theirs = world.gh.addSubject(9, "pr", "agent/7");
  theirs.author = "ruben";
  theirs.labels.push("agent");
  world.gh.addSubject(10, "pr", "agent/7-wip").author = "ruben";
  const slug = BOT_LOGIN.replace("[bot]", "");

  const typoRun = await world.route(
    { number: 8, comment_id: world.gh.comment(8, "ruben", `@${slug} please fix the test`).id },
    "pr-8",
  );
  const theirsQueue = await world.route({ number: 9, event: "pull_request", action: "opened" }, "agent/7");
  const wip = await first(
    { number: 10, comment_id: world.gh.comment(10, "ruben", `@${slug} look`).id },
    "pr-10",
  );

  assert.equal(typoRun.routed?.step?.task, "plan", "a mention asks the factory in, to answer");
  assert.equal(theirsQueue.routed?.requeue, "pr-9", "a person's PR from agent/7 isn't in the ticket's queue");
  assert.match(wip, /Ignored: .*#10 is from a -wip branch/);
});

test("a requeued run never starts a retro on an open PR: a director's agent:retro waits for the close", async () => {
  pr("agent", "agent:retro");
  world.gh.review(8, BOT_LOGIN, "Looks right.").commit = world.gh.subject(8).headOid;
  const comment = world.gh.comment(8, "ruben", "Thanks.");

  const requeued = await world.route({ number: 8, comment_id: comment.id }, "pr-8");
  // The run requeue started carries the comment's trigger on.
  const rerouted = await first({ number: 8, comment_id: comment.id }, "agent/7");

  assert.equal(requeued.routed?.requeue, "agent/7");
  assert.equal(rerouted, "plan #8", "the comment's plan, not the retro");
});

test("a requeued run keeps its trigger: a comment on a closed PR whose agent:retro stayed on gets no second retro", async () => {
  const closed = pr("agent", "agent:retro");
  closed.state = "MERGED";
  world.gh.comment(
    8,
    BOT_LOGIN,
    `Looked back.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=retro -->`,
  );
  // A director's comment on the closed PR waits in pr-8.
  const comment = world.gh.comment(8, "ruben", "Merged, thanks.");

  const requeued = await world.route({ number: 8, comment_id: comment.id }, "pr-8");
  const rerouted = await first({ number: 8, comment_id: comment.id }, "agent/7");

  assert.equal(requeued.routed?.requeue, "agent/7");
  assert.match(
    rerouted,
    /Ignored: .*#8 has had its retro/,
    "a resume would take the label as the factory's own",
  );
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

test("a human's comment after the App's question lifts needs-human and is answered by the plan", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "needs-human");
  world.gh.comment(7, BOT_LOGIN, "❓ Q1 …");
  const answer = world.gh.comment(7, "ruben", "Blue.");

  assert.equal(await first({ number: 7, comment_id: answer.id }), "plan #7");
  assert.deepEqual(world.gh.subject(7).labels, ["agent"]);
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
  world.gh.comment(7, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);

  assert.match(await first({ number: 7, action: "deleted", comment_id: 1 }), /Ignored: nothing to do/);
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
  world.gh.comment(10, BOT_LOGIN, `Noted.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);

  assert.equal(await first({ number: 7, event: "resume", action: null }), "implement #7");
  assert.equal(await first({ number: 9, event: "resume", action: null }), "plan #9");
  assert.match(await first({ number: 10, event: "resume", action: null }), /Ignored: nothing to do/);
});

test("a malformed trigger fails the routing step, naming what's wrong", async () => {
  const exit = await world.route({ number: 7, kind: "issue" as "ticket" });

  assert.equal(exit.code, 1);
  assert.match(exit.output, /kind must be ticket or pr, not 'issue'/);
});

/** Ticket #7's try 2, waiting in agent/7: its working comment, with implement failed. */
const tryTwo = () =>
  world.gh.comment(
    7,
    BOT_LOGIN,
    workingBody("Something went wrong: I'm trying again…", "8001", {
      task: "implement",
      checklist: {
        steps: [
          { task: "plan", key: "7" },
          { task: "implement", key: "7", end: "failed" },
        ],
        done: 1,
      },
      tries: 2,
    }),
  );

test("a rejected trigger that replaced a waiting try still routes its queue: a visitor's comment doesn't lose try 2", async () => {
  world.gh.roles.set("visitor", "read");
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:working");
  const trying = tryTwo();
  const comment = world.gh.comment(7, "visitor", "Is this done yet?");

  // Try 2 waited in agent/7, and the visitor's comment took its place.
  const exit = await world.route({ number: 7, actor: "visitor", comment_id: comment.id }, "agent/7");

  assert.match(exit.output, /Ignored: visitor doesn't direct the factory/);
  assert.deepEqual(
    [exit.routed?.step?.task, exit.routed?.step?.subject.key, exit.routed?.resumes?.commentId],
    ["implement", "7", trying.id],
  );
  assert.equal(exit.routed?.resumes?.tries, 2);
});

test("a rejected trigger that replaced a waiting hand-off still routes its queue: the hand-off's task runs", async () => {
  world.gh.roles.set("visitor", "read");
  const ticket = world.gh.addSubject(7, "ticket");
  ticket.labels.push("agent", "agent:implement");
  world.gh.comment(7, BOT_LOGIN, `Planned.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);
  pr("agent");
  world.gh.review(8, BOT_LOGIN, "Looks right.").commit = world.gh.subject(8).headOid;

  // A review on #8 handed off to implement on #7, whose run waited in agent/7 through the warm
  // window; a visitor's comment on #8 took its place.
  const comment = world.gh.comment(8, "visitor", "Nice.");
  const exit = await world.route({ number: 8, actor: "visitor", comment_id: comment.id }, "agent/7");

  assert.match(exit.output, /Ignored: visitor doesn't direct the factory/);
  assert.deepEqual([exit.routed?.subject?.key, exit.routed?.step?.task], ["7", "implement"]);
});

test("a person's PR from agent/<key> that replaced a waiting try leaves the try its queue's work, rejected or requeued", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent", "agent:working");
  tryTwo();
  const theirs = world.gh.addSubject(9, "pr", "agent/7");
  theirs.author = "ruben";

  // Without agent the PR is rejected; with it, it's requeued to its own queue, pr-9.
  const rejected = await world.route({ number: 9, event: "pull_request", action: "opened" }, "agent/7");
  theirs.labels.push("agent");
  const requeued = await world.route({ number: 9, event: "pull_request", action: "opened" }, "agent/7");

  assert.match(rejected.output, /isn't a factory ticket or PR/);
  assert.deepEqual([rejected.routed?.subject?.key, rejected.routed?.step?.task], ["7", "implement"]);
  assert.equal(requeued.routed?.requeue, "pr-9");
  assert.deepEqual([requeued.routed.subject?.key, requeued.routed.step?.task], ["7", "implement"]);
});
