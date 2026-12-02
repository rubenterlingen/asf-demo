// A run's sequence of tasks and its limits (lib/runs.ts), as pure decisions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  cancelledByPerson,
  inputStep,
  JOB_TIMEOUT_MINUTES,
  nextStep,
  redirectStep,
  repeatLimit,
  staysInRun,
  stepName,
  type DoneStep,
} from "../lib/runs.ts";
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

test("a fix plan pushed on a PR gets a review, the one review-fix round; a third review is a limit", () => {
  const once: DoneStep[] = [
    { task: "review", subject: pr },
    { task: "plan", subject: pr, pushed: true },
  ];

  assert.deepEqual(nextStep(pr, once, { pushed: true, pr }, soon), { step: { task: "review", subject: pr } });
  assert.equal(
    repeatLimit([...once, { task: "review", subject: pr }], { task: "review", subject: pr }),
    "the run had its one review-fix round",
  );
  assert.equal(
    repeatLimit(
      [
        { task: "review", subject: pr },
        { task: "plan", subject: pr },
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
    { task: "plan", subject: pr },
  ];

  assert.deepEqual(
    nextStep(ticket, done, { handOff: { task: "implement", subject: ticket }, pushed: false }, soon),
    { limit: "Implement already ran in this run" },
  );
  assert.equal(repeatLimit(done, { task: "plan", subject: pr }), "Plan already ran in this run");
});

test("a task's runs count per subject: plan on the ticket leaves plan on its PR free, and implement from a PR runs there", () => {
  const done: DoneStep[] = [
    { task: "plan", subject: ticket },
    { task: "implement", subject: ticket, pushed: true },
  ];

  assert.equal(repeatLimit(done, { task: "plan", subject: pr }), undefined);
  assert.equal(repeatLimit(done, { task: "implement", subject: pr }), undefined);
  assert.deepEqual(
    nextStep(
      ticket,
      [...done, { task: "plan", subject: pr }],
      { handOff: { task: "implement", subject: pr, note: "Rename it." }, pushed: false },
      soon,
    ),
    { step: { task: "implement", subject: pr, note: "Rename it." } },
  );
});

test("a hand-off goes on in the run only on the run's subject or the last task's", () => {
  assert.equal(staysInRun(pr, pr, { task: "plan", subject: ticket }), false);
  assert.equal(staysInRun(ticket, pr, { task: "implement", subject: ticket }), true);
  assert.equal(staysInRun(ticket, pr, { task: "review", subject: pr }), true);
});

test("a ticket's run hands the input left on its PR to plan there before it ends, once", () => {
  const done: DoneStep[] = [
    { task: "plan", subject: ticket },
    { task: "implement", subject: ticket, pushed: true },
    { task: "review", subject: pr },
  ];

  assert.deepEqual(nextStep(ticket, done, { pushed: false }, { ...soon, unhandled: pr }), {
    step: { task: "plan", subject: pr },
  });
  assert.deepEqual(
    nextStep(
      ticket,
      [...done, { task: "plan", subject: pr }],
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

test("a task a person stopped restarts once; a second stop leaves it stopped", () => {
  const implement = { task: "implement", subject: ticket } as const;
  const stopped: DoneStep[] = [{ ...implement, stopped: true }];

  assert.equal(repeatLimit(stopped, implement), undefined);
  assert.equal(
    repeatLimit([...stopped, { ...implement, stopped: true }], implement),
    "Implement already restarted once in this run",
  );
});

test("no task finishes twice, but a redirect to implement restarts it once", () => {
  const plan: DoneStep[] = [{ task: "plan", subject: ticket }];
  const implement: DoneStep[] = [...plan, { task: "implement", subject: ticket, stopped: true }];

  assert.equal(repeatLimit(plan, { task: "plan", subject: ticket }), "Plan already ran in this run");
  assert.deepEqual(redirectStep(implement, ticket, "Implement, stopped. Make it red.", 60_000), {
    step: { task: "implement", subject: ticket, interrupted: "Implement, stopped. Make it red." },
  });
  assert.deepEqual(
    redirectStep([...implement, { task: "implement", subject: ticket, stopped: true }], ticket, "", 60_000),
    { limit: "Implement already restarted once in this run" },
  );
  assert.deepEqual(redirectStep(implement, ticket, "", 61 * 60_000), {
    limit: "the run reached its 60 minutes",
  });
});

test("input at a boundary or in the warm window starts plan, on a ticket and on a PR, with its counts afresh", () => {
  assert.deepEqual(inputStep({ ref: ticket, kind: "ticket" }, 60_000), {
    step: { task: "plan", subject: ticket },
  });
  assert.deepEqual(inputStep({ ref: pr, kind: "pr" }, 60_000, "Then rename it."), {
    step: { task: "plan", subject: pr, note: "Then rename it." },
  });
});

test("a ticket's run reviews its PR when the PR's head moved since its last review, whoever pushed", () => {
  const reviewed: DoneStep[] = [
    { task: "plan", subject: ticket },
    { task: "review", subject: pr },
  ];

  assert.deepEqual(
    nextStep(ticket, [{ task: "plan", subject: ticket }], { pushed: false }, { ...soon, moved: pr }),
    {
      step: { task: "review", subject: pr },
    },
  );
  assert.deepEqual(nextStep(ticket, reviewed, { pushed: false }, { ...soon, moved: pr }), {
    step: { task: "review", subject: pr },
  });
  assert.deepEqual(
    nextStep(
      ticket,
      [...reviewed, { task: "review", subject: pr }],
      { pushed: false },
      { ...soon, moved: pr },
    ),
    { limit: "the run had its one review-fix round" },
  );
});

test("the workflow's job timeout is JOB_TIMEOUT_MINUTES, and a cancel in its last minutes is no person's (F5)", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  const [, minutes] = /^ {4}timeout-minutes: (\d+)\n {4}env:/m.exec(workflow) ?? [];
  const jobStarted = 0;
  const minute = (n: number) => n * 60_000;

  assert.equal(Number(minutes), JOB_TIMEOUT_MINUTES, "factory.yml's factory job and lib/runs.ts agree");
  assert.equal(cancelledByPerson(minute(JOB_TIMEOUT_MINUTES - 6), jobStarted), true);
  assert.equal(cancelledByPerson(minute(JOB_TIMEOUT_MINUTES - 5), jobStarted), false);
});
