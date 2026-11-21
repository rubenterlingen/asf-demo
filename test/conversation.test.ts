// What a person sees on a ticket or PR in the main scenarios, end to end, compared with the
// snapshots in test/snapshots/. `npm run test:snapshots` rewrites them after a deliberate change.
import { afterEach, beforeEach, test } from "node:test";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { Conversation, matchSnapshot } from "./support/conversation.ts";
import { World } from "./support/world.ts";

let world: World;
let talk: Conversation;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
  talk = new Conversation(world);
});
afterEach(async () => {
  await world.dispose();
});

/** A factory PR, #8 from `agent/7`. */
const pr = (...labels: string[]) => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7").labels.push(...labels);
};

test("a question on a PR is answered", async () => {
  pr("agent", "agent:review");

  await talk.comment(8, "ruben", "Why is it called fetchAll?");
  await talk.settle({ "comment-response": [{ reply: "It fetches every page, not just the first." }] });

  matchSnapshot("question-answered", talk.render(8));
});

test("a plan round: a question, an answer, the plan", async () => {
  world.gh.addSubject(7, "ticket");

  await talk.label(7, "ruben", "agent:plan");
  await talk.settle({
    plan: [{ reply: "❓ Which colour should the page be? I recommend blue.", labels: ["needs-human"] }],
  });
  await talk.comment(7, "ruben", "Blue.");
  await talk.settle({ plan: [{ reply: "I wrote the plan in the ticket body." }] });

  matchSnapshot("plan-round", talk.render(7));
});

test("triage on a ticket hands it to plan", async () => {
  world.gh.addSubject(7, "ticket");

  await talk.label(7, "ruben", "agent");
  await talk.settle({
    triage: [
      { reply: "I'll plan this ticket first: the page's colour is still open.", labels: ["agent:plan"] },
    ],
    plan: [{ reply: "❓ Which colour should the page be? I recommend blue.", labels: ["needs-human"] }],
  });

  matchSnapshot("triage-ticket", talk.render(7));
});

test("triage on a PR hands a question to comment response and starts a review beside it", async () => {
  pr();
  world.gh.comment(8, "ruben", "Why a new module?");

  await talk.label(8, "ruben", "agent");
  await talk.settle({
    triage: [
      {
        reply:
          "I'll answer the open comments: one asks why. I'll review this PR: no review covers its commits.",
        handoff: true,
        labels: ["agent:input-pending", "agent:review"],
      },
    ],
    review: [{ review: { body: "1 Standards finding.", comments: ["**1 · Standards**: a long name."] } }],
    "comment-response": [{ reply: "It keeps the parser apart from the client." }],
  });

  matchSnapshot("triage-pr", talk.render(8));
});

test("a review: findings on the lines and a summary", async () => {
  pr("agent");

  await talk.label(8, "ruben", "agent:review");
  await talk.settle({
    review: [
      {
        review: {
          body: "2 findings: 1 Standards, 1 Spec. Worst: **2 · Spec**, the plan asks for a retry.",
          comments: ["**1 · Standards**: `data` says nothing; name it `pages`."],
        },
      },
    ],
  });

  matchSnapshot("review", talk.render(8));
});

test("a failing run tries again, then says it couldn't finish after 3 tries", async () => {
  world.gh.addSubject(7, "ticket");

  await talk.label(7, "ruben", "agent:implement");
  await talk.settle({
    implement: [{ complete: false }, { complete: false }, { complete: false }],
  });

  matchSnapshot("retries", talk.render(7));
});

test("the chain guard pauses after 3 runs without a human", async () => {
  pr("agent", "agent:review");
  const review = { review: { body: "No findings.", comments: [] } };

  for (let i = 0; i < 4; i++) {
    await talk.push(8, BOT_LOGIN);
    await talk.settle({ review: [review] });
  }

  matchSnapshot("pause", talk.render(8));
});
