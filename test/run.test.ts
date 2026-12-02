// One run per subject, end to end: the routing step, the tasks one after the other in one job,
// the checklist, the limits, the next try, and the runs a run starts on other subjects.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { BOT_LOGIN, INSTALLATION_ID } from "./support/fake-github.ts";
import { runBin } from "./support/bin.ts";
import { REPO, WORKFLOW_REF, World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** The runs a run's end started, as `#<number> try <n>`. */
const started = () =>
  world.gh.workflowRuns.map((run) => `#${run.inputs.number ?? ""} try ${run.inputs.try ?? ""}`);

const review = (body = "No findings.") => ({ review: { body, comments: [] } });

/** A plan written, its reply, and the hand-off to implement: a clear ticket's plan, without a go. */
const clearPlan = {
  tools: {
    calls: [
      { name: "write_plan", args: { plan: "Goal: a page." } },
      { name: "set_labels", args: { add: ["planned"], remove: ["agent:plan"] } },
      { name: "reply", args: { text: "I wrote the plan, and I'm starting without a go: it was clear." } },
      { name: "hand_off", args: { task: "implement" } },
    ],
  },
};

test("a clear ticket's run plans, implements and reviews the PR in one job, under one working comment", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    event: { event: "issues", action: "labeled", label: "agent" },
    claude: {
      tasks: {
        plan: clearPlan,
        implement: { commit: { file: "page.md", content: "A page" }, pr: "Add a page\n\nA page." },
        review: review(),
      },
    },
  });

  await job.begin();
  const checklistAtStart = world.gh.checklists(7);
  const labelsAtStart = [...world.gh.subject(7).labels];
  const { code, output } = await job.run();
  const end = await job.end();

  assert.equal(code, 0, output);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(checklistAtStart, ["- [ ] **Plan**"]);
  assert.deepEqual(labelsAtStart, ["agent", "agent:working"]);
  const pr = [...world.gh.subjects.values()].find((s) => s.kind === "pr");
  assert.ok(pr);
  assert.deepEqual(world.gh.replies(7), [
    "I wrote the plan, and I'm starting without a go: it was clear.",
    `I opened #${String(pr.number)}.`,
  ]);
  assert.deepEqual(
    world.gh.appReviews(pr.number).map((r) => r.review),
    ["COMMENT No findings."],
  );
  assert.deepEqual(world.gh.working(7), [], "the run's end takes its working comment off");
  assert.deepEqual(
    world.gh.subject(7).labels,
    ["agent", "planned"],
    "agent:working and the task labels are off",
  );
  assert.deepEqual(pr.labels, ["agent"]);
  assert.deepEqual(
    world.gh.tags(7).map((tag) => [tag.task, tag.run]),
    [
      ["plan", `${job.runId}-1`],
      ["implement", `${job.runId}-1`],
    ],
    "each task's replies carry its own task, in the run's tag",
  );
  assert.deepEqual(
    world.gh.labelEvents
      .filter((e) => e.label.startsWith("agent:") && e.label !== "agent:working")
      .map((e) => `${e.action} ${e.label} #${String(e.number)}`),
    [
      "labeled agent:plan #7",
      "unlabeled agent:plan #7",
      "labeled agent:implement #7",
      "unlabeled agent:implement #7",
      `labeled agent:review #${String(pr.number)}`,
      `unlabeled agent:review #${String(pr.number)}`,
    ],
    "the task label shows the task at work",
  );
  assert.deepEqual(started(), []);
});

test("a reply without a hand-off ends the run, and the working comment's checklist ticked each task as it went", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.comment(7, "ruben", "Make it blue.");
  const go = world.gh.comment(7, "ruben", "Go.");
  const job = world.job({
    number: 7,
    task: "plan",
    claude: {
      tasks: {
        plan: {
          tools: {
            calls: [
              { name: "reply", args: { text: "Starting." } },
              { name: "hand_off", args: { task: "implement", approval: go.url } },
            ],
          },
        },
        implement: { reply: "It's in place already." },
      },
    },
  });

  await job.begin();
  // The checklist as the second task works: the run's state, as the runner rewrites the comment.
  writeFileSync(join(world.dir, "seen"), "");
  await job.run();
  const state = job.state as {
    checklist: { steps: { task: string }[]; done: number };
    end: { kind: string };
  };
  await job.end();

  assert.deepEqual(state.checklist, {
    steps: [
      { task: "plan", key: "7" },
      { task: "implement", key: "7" },
    ],
    done: 2,
  });
  assert.equal(state.end.kind, "done");
  assert.deepEqual(world.gh.replies(7), ["Starting.", "It's in place already."]);
});

test("a ticket's run hands input left on its PR to plan there before it ends", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");
  pr.closes.push(7);
  world.gh.comment(8, "ruben", "Why fetchAll?");

  await world
    .job({
      number: 7,
      claude: {
        tasks: {
          implement: { commit: { file: "page.md", content: "A page" }, pr: "Add a page\n\nCloses #7" },
          review: review(),
          "plan-pr": { reply: "It fetches every page." },
        },
      },
    })
    .all();

  assert.deepEqual(world.gh.replies(7), ["I updated #8."]);
  assert.deepEqual(world.gh.replies(8), ["It fetches every page."]);
  assert.deepEqual(
    world.gh.appReviews(8).map((r) => r.review),
    ["COMMENT No findings."],
  );
});

test("a run that reaches a limit stops at the next task boundary, notes where in its working comment, and waits for a human", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "plan",
    jobStartedAt: Date.now() - 61 * 60_000,
    claude: { tasks: { plan: clearPlan } },
  });

  const { end } = await job.all();

  assert.equal(end.code, 0, end.output);
  // The working comment, posted as the run began, became the note.
  const [note, reply] = world.gh.subject(7).comments.map((c) => c.body);
  assert.match(reply ?? "", /^I wrote the plan/);
  assert.equal(
    note ?? "",
    "I've stopped here: the run reached its 60 minutes. Reply to carry on.\n\n- ✓ Plan\n\n<!-- factory-paused -->",
  );
  assert.deepEqual(world.gh.subject(7).labels, ["agent", "planned", "needs-human"]);
  assert.deepEqual(started(), []);
});

test("the queue's other work gets its run however the run ends: at a limit, or at its last try's failure", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  // The ticket's PR, which has no review yet: work in the queue beside the ticket's plan.
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent");
  const limited = world.job({
    number: 7,
    task: "plan",
    jobStartedAt: Date.now() - 61 * 60_000,
    claude: { tasks: { plan: clearPlan } },
  });
  await limited.all();
  const atLimit = started();
  world.gh.subject(7).labels = ["agent"];
  const last = world.job({
    number: 7,
    task: "plan",
    try: 3,
    claude: { tasks: { plan: { complete: false } } },
  });
  await last.all();

  assert.match(limited.state?.end ? JSON.stringify(limited.state.end) : "", /limit/);
  assert.deepEqual(atLimit, ["#8 try 1"], "the PR's review, at a limit");
  assert.deepEqual(started(), ["#8 try 1", "#8 try 1"], "and at the last try's failure");
});

test("a hand-off to implement on the PR's ticket ends the PR's run, and its end starts the ticket's run, at the task's label", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  // The ticket's plan answered it: the queue's first work is the PR's.
  world.gh.comment(7, BOT_LOGIN, `Planned.\n\n<!-- factory-reply 8001-1 ${world.gh.now()} task=plan -->`);
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");
  pr.closes.push(7);
  const asked = world.gh.comment(8, "ruben", "Build the rest on the ticket.");

  await world
    .job({
      number: 8,
      task: "plan",
      claude: {
        tools: {
          calls: [
            { name: "hand_off", args: { task: "implement", on: "7", approval: asked.url } },
            { name: "reply", args: { text: "Handing this to implement on #7." } },
          ],
        },
      },
    })
    .all();
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  run.status = "in_progress";
  const ticketRun = world.job({
    number: 7,
    task: null,
    queue: "agent/7",
    runId: String(run.id),
    claude: { reply: "A question." },
  });
  await ticketRun.all();

  assert.deepEqual(started(), ["#7 try 1", "#8 try 1"], "then the PR's review, which it has none of");
  assert.equal(run.workflow, "factory-events.yml", "the workflow this run runs from");
  assert.deepEqual(
    world.gh.replies(7),
    ["Planned.", "A hand-off asks for implement here.", "A question."],
    "the ticket's run starts at implement, as the hand-off's comment asks",
  );
  assert.deepEqual(world.gh.subject(7).labels, ["agent"]);
});

test("input on the PR after a ticket run's last task boundary starts the PR's own run, from the ticket run's end", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");
  const job = world.job({ number: 7, task: "plan", claude: { reply: "A question." } });

  await job.begin();
  await job.run();
  // The PR's run stepped aside: the ticket's run was at work.
  world.gh.comment(8, "ruben", "Why fetchAll?");
  await job.end();

  assert.deepEqual(started(), ["#8 try 1"]);
});

test("the runs a run's end starts are one per queue: a ticket and its PR, both with input, get one run, which routes for both", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent");
  const job = world.job({ number: 7, task: "plan", claude: { reply: "A question." } });

  await job.begin();
  await job.run();
  // Input after the run's last task boundary, on its PR and on the ticket itself.
  world.gh.comment(8, "ruben", "Why fetchAll?");
  world.gh.comment(7, "ruben", "And blue.");
  await job.end();

  assert.deepEqual(
    world.gh.workflowRuns.map((run) => `#${run.inputs.number ?? ""} ${run.inputs.queue ?? ""}`),
    ["#8 agent/7"],
    "the second would replace the first, waiting behind this run's end",
  );
});

test("a failed task's next try carries on from the checklist: the tasks done stay done", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const first = world.job({
    number: 7,
    task: "plan",
    claude: { tasks: { plan: clearPlan, implement: { complete: false } } },
  });
  await first.all();
  const trying = world.gh.working(7);
  const checklist = world.gh.checklists(7);
  const retry = world.job({
    number: 7,
    task: null,
    try: 2,
    queue: "agent/7",
    claude: { tasks: { implement: { reply: "It's in place already." } } },
  });
  await retry.begin();
  const resumed = world.gh.checklists(7);
  await retry.run();
  await retry.end();

  assert.deepEqual(started(), ["#7 try 2"]);
  assert.deepEqual(trying, [`${first.runId} Something went wrong: I'm trying again…`]);
  assert.deepEqual(checklist, ["- ✓ Plan\n- ✗ Implement"]);
  assert.deepEqual(resumed, ["- ✓ Plan\n- [ ] **Implement**"], "the next try took the comment over");
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.replies(7), [
    "I wrote the plan, and I'm starting without a go: it was clear.",
    "It's in place already.",
  ]);
});

test("a ticket's try 2 that a push to its PR replaced in the queue isn't lost: the PR's run resumes the ticket, then starts the queue's run for the push", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  await world
    .job({ number: 7, task: "plan", claude: { tasks: { plan: clearPlan, implement: { complete: false } } } })
    .all();
  // The ticket's PR, from an earlier run, which a person pushes to.
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.closes.push(7);
  const push = { number: pr.number, event: "pull_request", action: "synchronize" };
  const outputs = join(world.dir, "outputs");
  // Try 2 waited in agent/7, and the push's run took its place.
  const routed = await runBin(
    "route.ts",
    {
      GITHUB_API_URL: world.gh.url,
      GITHUB_OUTPUT: outputs,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "rubenterlingen/asf-demo",
      GITHUB_WORKFLOW_REF: WORKFLOW_REF,
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      FACTORY_REPO: REPO,
      FACTORY_NUMBER: String(pr.number),
      FACTORY_QUEUE: "agent/7",
      FACTORY_TRIGGER: JSON.stringify(world.payload(push)),
      ...world.appEnv,
    },
    join(world.dir, "summary.md"),
  );
  const survivor = world.job({
    number: 7,
    event: push,
    queue: "agent/7",
    claude: { tasks: { implement: { reply: "It's in place already." }, review: review() } },
  });
  await survivor.all();

  assert.equal(
    readFileSync(outputs, "utf8"),
    `repo=${REPO}\nnumber=7\ntry=2\ntask=implement\n`,
    routed.output,
  );
  assert.deepEqual(world.gh.working(7), [], 'the ticket\'s retry is done: no "trying again" left');
  assert.equal(world.gh.replies(7).at(-1), "It's in place already.");
  assert.deepEqual(
    started(),
    ["#7 try 2", `#${String(pr.number)} try 1`],
    "the push's review waits in the queue",
  );
  assert.equal(world.gh.workflowRuns.at(-1)?.inputs.queue, "agent/7");
});

test("a visitor's comment that replaced a ticket's try 2 in the queue isn't lost: its run is ignored for the comment, and does try 2", async () => {
  world.gh.roles.set("visitor", "read");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  await world
    .job({ number: 7, task: "plan", claude: { tasks: { plan: clearPlan, implement: { complete: false } } } })
    .all();
  const visit = { actor: "visitor", comment_id: world.gh.comment(7, "visitor", "Done yet?").id };
  const outputs = join(world.dir, "outputs");
  // Try 2 waited in agent/7, and the visitor's comment's run took its place.
  const routed = await runBin(
    "route.ts",
    {
      GITHUB_API_URL: world.gh.url,
      GITHUB_OUTPUT: outputs,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "rubenterlingen/asf-demo",
      GITHUB_WORKFLOW_REF: WORKFLOW_REF,
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      FACTORY_REPO: REPO,
      FACTORY_NUMBER: "7",
      FACTORY_QUEUE: "agent/7",
      FACTORY_TRIGGER: JSON.stringify(world.payload({ number: 7, ...visit })),
      ...world.appEnv,
    },
    join(world.dir, "summary.md"),
  );
  const survivor = world.job({
    number: 7,
    event: visit,
    queue: "agent/7",
    claude: { tasks: { implement: { reply: "It's in place already." } } },
  });
  const { begin } = await survivor.all();

  assert.match(routed.output, /Ignored: visitor doesn't direct the factory/);
  assert.equal(
    readFileSync(outputs, "utf8"),
    `repo=${REPO}\nnumber=7\ntry=2\ntask=implement\n`,
    routed.output,
  );
  assert.match(begin.output, /Resuming implement/);
  assert.deepEqual(world.gh.working(7), [], 'try 2 is done: no "trying again" left');
  assert.equal(world.gh.replies(7).at(-1), "It's in place already.");
  assert.deepEqual(world.gh.subject(7).labels.includes("agent:working"), false);
});

test("a team repo's workflow passes its GitHub event on: the run reads it from Actions' event file", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Blue, please.");
  const job = world.job({
    number: 7,
    webhook: {
      name: "issue_comment",
      payload: {
        action: "created",
        repository: { full_name: REPO },
        installation: { id: INSTALLATION_ID },
        issue: { number: 7 },
        comment: { id: comment.id },
        sender: { login: "ruben", type: "User" },
      },
    },
    claude: { reply: "Blue it is." },
  });

  const { begin } = await job.all();

  assert.match(begin.output, /Starting plan on .*#7, for its unanswered input\./);
  assert.deepEqual(world.gh.replies(7), ["Blue it is."]);
});

test("the routing step, the run job's first, names the subject, its try and the first task, or none; a run in the wrong queue moves its trigger to the right one", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(9, "ticket");
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent");
  const comment = world.gh.comment(8, "ruben", "Why fetchAll?");
  const outputs = (number: number) => join(world.dir, `outputs-${String(number)}`);
  const env = (number: number, queue: string, trigger: object) => ({
    GITHUB_API_URL: world.gh.url,
    GITHUB_OUTPUT: outputs(number),
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "rubenterlingen/asf-demo",
    GITHUB_WORKFLOW_REF: WORKFLOW_REF,
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: "1",
    FACTORY_REPO: REPO,
    FACTORY_NUMBER: String(number),
    FACTORY_QUEUE: queue,
    FACTORY_TRIGGER: JSON.stringify(world.payload({ number, ...trigger })),
    ...world.appEnv,
  });
  const labeled = { event: "issues", action: "labeled", label: "agent" };

  const routed = await runBin("route.ts", env(7, "agent/7", labeled), join(world.dir, "summary-7.md"));
  const ignored = await runBin("route.ts", env(9, "agent/9", labeled), join(world.dir, "summary-9.md"));
  const requeued = await runBin(
    "route.ts",
    env(8, "pr-8", { comment_id: comment.id }),
    join(world.dir, "summary-8.md"),
  );

  assert.equal(routed.code, 0, routed.output);
  assert.equal(readFileSync(outputs(7), "utf8"), `repo=${REPO}\nnumber=7\ntry=1\ntask=plan\n`);
  assert.equal(readFileSync(outputs(9), "utf8"), `repo=${REPO}\nnumber=9\ntry=1\ntask=\n`);
  assert.match(ignored.output, /isn't a factory ticket or PR/);
  assert.equal(requeued.code, 0, requeued.output);
  assert.equal(readFileSync(outputs(8), "utf8"), `repo=${REPO}\nnumber=8\ntry=1\ntask=\n`);
  assert.deepEqual(
    world.gh.workflowRuns.map((run) => run.inputs),
    [{ repo: REPO, number: "8", try: "1", queue: "agent/7" }],
    "a run starts in the right queue",
  );
  assert.deepEqual(
    world.gh.pendingMarks().map((m) => [m.queue, m.key, JSON.parse(m.trigger ?? "null") as unknown]),
    [["agent/7", "8", world.payload({ number: 8, comment_id: comment.id })]],
    "the trigger waits there as a mark, by the same actor, for that run to check again",
  );
  assert.deepEqual(world.gh.working(7), [], "it posts nothing");
  assert.equal(
    world.gh.subject(7).comments.some((c) => c.author === BOT_LOGIN),
    false,
  );
});
