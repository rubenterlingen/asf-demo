// A run's sequence of tasks and its limits (lib/runs.ts), as pure decisions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nextStep, repeatLimit, staysInRun, stepName, type DoneStep } from "../lib/runs.ts";
import { parseRepo } from "../lib/subject.ts";

const repo = parseRepo("rubenterlingen/portfolio");
const ticket = { repo, key: "7" };
const pr = { repo, key: "8" };
const other = { repo, key: "9" };
const soon = { elapsedMs: 60_000 };

test("plan's hand-off to implement goes on in the run, and implement's PR gets a review", () => {
  const plan: DoneStep[] = [{ task: "plan", subject: ticket }];
  const implement: DoneStep[] = [...plan, { task: "implement", subject: ticket, pushed: true }];

  assert.deepEqual(
    nextStep(ticket, plan, { handOff: { task: "implement", subject: ticket }, pushed: false }, soon),
    { step: { task: "implement", subject: ticket } },
  );
  assert.deepEqual(nextStep(ticket, implement, { pushed: true, pr }, soon), {
    step: { task: "review", subject: pr },
  });
});

test("a reply without a hand-off ends the run", () => {
  assert.deepEqual(nextStep(ticket, [{ task: "plan", subject: ticket }], { pushed: false }, soon), {
    end: true,
  });
});

test("a fix a comment response pushed gets a review, the one review-fix round; a third review is a limit", () => {
  const once: DoneStep[] = [
    { task: "review", subject: pr },
    { task: "comment-response", subject: pr, pushed: true },
  ];

  assert.deepEqual(nextStep(pr, once, { pushed: true }, soon), { step: { task: "review", subject: pr } });
  assert.equal(
    repeatLimit([...once, { task: "review", subject: pr }], { task: "review", subject: pr }),
    "the run had its one review-fix round",
  );
  assert.equal(
    repeatLimit(
      [
        { task: "review", subject: pr },
        { task: "comment-response", subject: pr },
      ],
      {
        task: "review",
        subject: pr,
      },
    ),
    "Review already ran in this run",
    "no fix, no second review",
  );
});

test("no task runs twice in a run: a second one is a limit", () => {
  const done: DoneStep[] = [
    { task: "plan", subject: ticket },
    { task: "implement", subject: ticket, pushed: true },
    { task: "review", subject: pr },
    { task: "comment-response", subject: pr },
  ];

  assert.deepEqual(
    nextStep(ticket, done, { handOff: { task: "implement", subject: ticket }, pushed: false }, soon),
    { limit: "Implement already ran in this run" },
  );
});

test("a hand-off goes on in the run only on the run's subject or the last task's", () => {
  assert.equal(staysInRun(pr, pr, { task: "plan", subject: ticket }), false);
  assert.equal(staysInRun(ticket, pr, { task: "implement", subject: ticket }), true);
  assert.equal(staysInRun(ticket, pr, { task: "review", subject: pr }), true);
});

test("a ticket's run hands the input left on its PR to a comment response before it ends, once", () => {
  const done: DoneStep[] = [
    { task: "implement", subject: ticket, pushed: true },
    { task: "review", subject: pr },
  ];

  assert.deepEqual(nextStep(ticket, done, { pushed: false }, { ...soon, unhandled: pr }), {
    step: { task: "comment-response", subject: pr },
  });
  assert.deepEqual(
    nextStep(
      ticket,
      [...done, { task: "comment-response", subject: pr }],
      { pushed: false },
      {
        ...soon,
        unhandled: pr,
      },
    ),
    { end: true },
  );
});

test("a run past its 60 minutes stops at the next task boundary", () => {
  const done: DoneStep[] = [{ task: "plan", subject: ticket }];

  assert.deepEqual(
    nextStep(
      ticket,
      done,
      { handOff: { task: "implement", subject: ticket }, pushed: false },
      {
        elapsedMs: 60 * 60_000,
      },
    ),
    { limit: "the run reached its 60 minutes" },
  );
  assert.deepEqual(nextStep(ticket, done, { pushed: false }, { elapsedMs: 90 * 60_000 }), { end: true });
});

test("the checklist names a step on another subject by it", () => {
  assert.equal(stepName({ task: "review", subject: pr }, ticket), "Review on #8");
  assert.equal(stepName({ task: "plan", subject: ticket }, ticket), "Plan");
  assert.equal(stepName({ task: "plan", subject: { repo, key: "POR-1" } }, other), "Plan on POR-1");
});
