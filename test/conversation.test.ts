// What a person sees on a ticket or PR in the main scenarios, end to end: the page after each
// thing that happens, compared with the snapshots in test/snapshots/. `npm run test:snapshots`
// rewrites them after a deliberate change.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { Conversation, matchSnapshot } from "./support/conversation.ts";
import { World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** A conversation on ticket #7. */
const ticket = () => {
  world.gh.addSubject(7, "ticket");
  return new Conversation(world, 7);
};

/** A conversation on factory PR #8, from `agent/7`, with `labels`. */
const pr = (...labels: string[]) => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7").labels.push(...labels);
  return new Conversation(world, 8);
};

const QUESTION = "❓ Which colour should the page be? I recommend blue.";
const fails = { complete: false } as const;
const reviewed = (body: string, ...comments: string[]) => ({
  review: { body, comments: comments.map((c, i) => ({ path: "src/fetch.ts", line: 10 + i, body: c })) },
});

test("a question on a PR is answered", async () => {
  const talk = pr("agent", "agent:review");

  await talk.comment("ruben", "Why is it called fetchAll?");
  await talk.settle({ "comment-response": [{ reply: "It fetches every page, not just the first." }] });

  matchSnapshot("question-answered", talk.timeline);
});

test("a plan round: a question, an answer, the plan", async () => {
  const talk = ticket();

  await talk.label("ruben", "agent:plan");
  await talk.settle({ plan: [{ reply: QUESTION }] });
  await talk.comment("ruben", "Blue.");
  await talk.settle({
    plan: [{ reply: "I wrote the plan in the ticket body. Say go when you want me to build it." }],
  });

  matchSnapshot("plan-round", talk.timeline);
});

test("an answer that says go: plan writes the plan and hands the ticket to implement", async () => {
  const talk = ticket();

  await talk.label("ruben", "agent:plan");
  await talk.settle({ plan: [{ reply: QUESTION }] });
  await talk.comment("ruben", "Blue. Looks good, go ahead and build it.");
  await talk.settle({
    plan: [
      {
        reply: "I wrote the plan in the ticket body, and I'm starting the implementation.",
        unlabels: ["agent:plan"],
        labels: ["planned", "agent:implement"],
      },
    ],
    implement: [{ reply: "I opened #9." }],
  });

  matchSnapshot("plan-go", talk.timeline);
});

test("triage on a ticket hands it to plan", async () => {
  const talk = ticket();

  await talk.label("ruben", "agent");
  await talk.settle({
    triage: [
      { reply: "I'll plan this ticket first: the page's colour is still open.", labels: ["agent:plan"] },
    ],
    plan: [{ reply: QUESTION }],
  });

  matchSnapshot("triage-ticket", talk.timeline);
});

test("triage on a PR hands a question to comment response and starts a review beside it", async () => {
  const talk = pr();
  world.gh.comment(8, "ruben", "Why a new module?");

  await talk.label("ruben", "agent");
  await talk.settle({
    triage: [
      {
        reply:
          "I'll answer the open comments: one asks why. I'll review this PR: no review covers its commits.",
        handoff: true,
        labels: ["agent:input-pending", "agent:review"],
      },
    ],
    review: [reviewed("1 Standards finding.", "**1 · Standards**: `data` says nothing; name it `pages`.")],
    "comment-response": [{ reply: "It keeps the parser apart from the client." }],
  });

  matchSnapshot("triage-pr", talk.timeline);
});

test("triage on a PR with nothing to do says so", async () => {
  const talk = pr();

  await talk.label("ruben", "agent");
  await talk.settle({
    triage: [{ reply: "There's nothing for me to do here: my last review covers the newest commit." }],
  });

  matchSnapshot("triage-nothing", talk.timeline);
});

test("triage on a PR leaves a review at work to itself", async () => {
  const talk = pr();
  world.gh.addRun(6001, "review", 8);

  await talk.label("ruben", "agent");
  await talk.settle({
    triage: [{ reply: "A review is already running on this PR, so I'll leave the review to that." }],
  });

  matchSnapshot("triage-running", talk.timeline);
});

test("agent added next to a task label starts nothing", async () => {
  const talk = ticket();

  await talk.label("ruben", "agent:plan");
  await talk.settle({ plan: [{ reply: QUESTION }] });
  await talk.label("ruben", "agent");
  await talk.settle();

  matchSnapshot("agent-beside-task-label", talk.timeline);
});

test("a review: findings on their lines and a summary", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({
    review: [
      reviewed(
        "2 findings: 1 Standards, 1 Spec. Worst: **2 · Spec**, the plan asks for a retry.",
        "**1 · Standards**: `data` says nothing; name it `pages`.",
        "**2 · Spec**: the plan asks for a retry on a 502; this gives up.",
      ),
    ],
  });

  matchSnapshot("review", talk.timeline);
});

test("fix 1 and 3: a reply to the review starts a comment response", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({
    review: [
      reviewed(
        "3 findings.",
        "**1 · Standards**: a long name.",
        "**2 · Spec**: no retry.",
        "**3 · Standards**: a dead branch.",
      ),
    ],
  });
  await talk.comment("ruben", "Fix 1 and 3.");
  await talk.settle({
    "comment-response": [{ reply: "I renamed it and took the dead branch out, in one commit." }],
  });

  matchSnapshot("fix-1-and-3", talk.timeline);
});

test("a failing run tries again quietly, then says it couldn't finish after 3 tries", async () => {
  const talk = ticket();

  await talk.label("ruben", "agent:implement");
  await talk.comment("ruben", "Please start with the header.");
  await talk.settle({
    implement: [fails, fails, fails],
    "comment-response": [{ reply: "I'll start with the header next time." }],
  });

  matchSnapshot("retries", talk.timeline);
});

test("a retry that can't be sent ends in the fallback reply", async () => {
  const talk = ticket();
  world.gh.failStart = (_, inputs) => inputs.try !== "1";

  await talk.label("ruben", "agent:implement");
  await talk.settle({ implement: [fails] });

  matchSnapshot("dropped-retry", talk.timeline);
});

test("a reply in a review thread is answered in that thread, with nothing more on the PR", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({
    review: [reviewed("1 Standards finding.", "**1 · Standards**: `data` says nothing; name it `pages`.")],
  });
  const [finding] = world.gh.subject(8).reviews.flatMap((r) => r.comments);
  assert.ok(finding);
  await talk.replyInThread("ruben", finding, "Why `pages`?");
  await talk.settle({
    "comment-response": [{ threadReply: { to: finding.id, body: "It holds the pages the API returned." } }],
  });

  matchSnapshot("thread-answered", talk.timeline);
});

test("after a failed review, try again restarts it", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({ review: [fails, fails, fails] });
  await talk.comment("ruben", "Try again.");
  await talk.settle({
    "comment-response": [
      { reply: "Starting the review again.", unlabels: ["agent:review"], labels: ["agent:review"] },
    ],
    review: [reviewed("No findings.")],
  });

  matchSnapshot("review-try-again", talk.timeline);
});

test("the chain guard pauses after 3 runs without a human, and a human's push lifts it", async () => {
  const talk = pr("agent", "agent:review");

  for (let i = 0; i < 4; i++) {
    await talk.push(BOT_LOGIN);
    await talk.settle({ review: [reviewed("No findings.")] });
  }
  await talk.push("ruben");
  await talk.settle({ review: [reviewed("No findings.")] });

  matchSnapshot("pause", talk.timeline);
});

test("a retro after a merge: what went wrong on the PR becomes a retro PR", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({
    review: [reviewed("1 finding.", "**1 · Standards**: `data` says nothing; name it `pages`.")],
  });
  await talk.close("ruben");
  await talk.settle({ retro: [{ reply: "I filed #12, #13 and #14, and opened #15 for #12 and #13." }] });

  matchSnapshot("retro", talk.timeline);
});

test("a PR that closes with nothing gone wrong gets no retro", async () => {
  const talk = pr("agent");

  await talk.label("ruben", "agent:review");
  await talk.settle({ review: [reviewed("No findings.")] });
  await talk.close("ruben");
  await talk.settle();

  matchSnapshot("no-retro", talk.timeline);
});
