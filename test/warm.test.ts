// The warm window (Q222): after a normal end, and after a limit's needs-human, the job keeps
// listening for FACTORY_LISTEN_MINUTES, with agent:working off and no working comment; new input
// there starts the next task in the same job. The job's 90 minutes bound it all, so End gets to run.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { World } from "./support/world.ts";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** Waits for `condition`, checking every 50 ms, for at most 20 s. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

const started = () => world.gh.workflowRuns.map((run) => `#${run.inputs.number ?? ""}`);

test("after a normal end the run listens, agent:working off and no working comment, and new input starts the next task in the same job", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const prompts = join(world.dir, "plan-prompts");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    listenMinutes: 0.05,
    claude: { tasks: { plan: { promptLog: prompts, reply: "Planned." } } },
  });

  await job.begin();
  const started_ = Date.now();
  const running = job.run();
  const subject = world.gh.subject(7);
  const listening = () =>
    world.gh.replies(7).length === 1 &&
    !subject.labels.includes("agent:working") &&
    world.gh.working(7).length === 0;
  await until(listening, "the run to listen");
  const asked = world.gh.comment(7, "ruben", "One more thing: make it red.");
  const working: string[] = [];
  await until(() => {
    working.push(...world.gh.working(7));
    return world.gh.replies(7).length === 2;
  }, "the next task's reply");
  const run = await running;
  const state = job.state as { done: { task: string }[]; end: { kind: string } };
  const end = await job.end();

  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["Planned.", "Planned."]);
  assert.deepEqual(
    state.done.map((d) => d.task),
    ["plan", "plan"],
  );
  assert.equal(state.end.kind, "done");
  assert.match(readFileSync(prompts, "utf8").split("You're grilling")[2] ?? "", /make it red/);
  assert.ok(working.length > 0, "the next task had a working comment");
  assert.ok(
    subject.labelHistory.filter((c) => c.action === "labeled" && c.label === "agent:working").length >= 2,
    "agent:working went back on for the next task",
  );
  assert.ok(world.gh.reactions.some((r) => r.id === asked.id && r.content === "eyes"));
  // Answered in this job: its end starts no run for it.
  assert.deepEqual(started(), []);
  assert.deepEqual(world.gh.working(7), []);
  assert.ok(!subject.labels.includes("agent:working"));
  // The window, reset by the input, ran out three seconds after the last task.
  assert.ok(Date.now() - started_ < 20_000);
});

for (const agent of ["claude", "copilot"] as const) {
  test(`the same task again in the warm window resumes its agent's session; a different task starts afresh (${agent})`, async () => {
    world.gh.addSubject(7, "ticket").labels.push("agent");
    world.gh.addSubject(8, "pr", "agent/7");
    const sessions = join(world.dir, "sessions");
    const args = join(world.dir, "args");
    const job = world.job({
      number: 7,
      task: "plan",
      agent,
      // Claude Code's run as the agent's own user, whose home keeps the session.
      agentUser: agent === "claude",
      pollMs: 200,
      listenMinutes: 0.2,
      claude: {
        tasks: {
          plan: { sessionLog: sessions, argsLog: args, reply: "Planned." },
          "comment-response": { sessionLog: sessions, reply: "Answered." },
        },
      },
    });

    await job.begin();
    const running = job.run();
    await until(() => world.gh.replies(7).length === 1, "the plan's reply");
    world.gh.comment(7, "ruben", "One more thing: make it red.");
    await until(() => world.gh.replies(7).length === 2, "the plan's second reply");
    world.gh.comment(8, "ruben", "Why red?");
    await until(() => world.gh.replies(8).length === 1, "the PR's answer");
    const run = await running;

    assert.equal(run.code, 0, run.output);
    const [first = "", again = "", other = ""] = readFileSync(sessions, "utf8").trim().split("\n");
    const [session = "", none] = first.split(" ");
    assert.equal(none, "-", "the first plan starts afresh");
    assert.equal(again, `${session} ${session}`, "plan again carries on its session");
    assert.match(other, / -$/, "comment response starts afresh");
    assert.doesNotMatch(other, new RegExp(session));
    const flags = readFileSync(args, "utf8");
    assert.equal(flags.match(/--resume/g)?.length, 1, "only the second plan resumes");
    assert.match(flags, new RegExp(`--resume[ =]'?${session}`));
    const state = job.state as { done: { task: string; session?: string }[] };
    assert.deepEqual(
      state.done.map((d) => d.task),
      ["plan", "plan", "comment-response"],
    );
    assert.equal(state.done[1]?.session, session);
  });
}

test("a failure gets no warm window: the job ends at once", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    listenMinutes: 10,
    claude: { tasks: { plan: { complete: false } } },
  });

  await job.begin();
  const run = await job.run();

  assert.equal(run.code, 1, run.output);
  assert.equal((job.state as { end: { kind: string } }).end.kind, "failed");
});

test("past the job's 90 minutes the runner starts no task, so End gets the job's last minutes", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const prompts = join(world.dir, "plan-prompts");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    listenMinutes: 10,
    jobStartedAt: Date.now() - 91 * 60_000,
    claude: { tasks: { plan: { promptLog: prompts, reply: "Planned." } } },
  });

  const { run, end } = await job.all();

  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.ok(!existsSync(prompts), "no agent started");
  assert.deepEqual((job.state as { end: unknown }).end, {
    kind: "limit",
    why: "the job reached its 90 minutes",
  });
  assert.ok(world.gh.subject(7).labels.includes("needs-human"));
});

test("the warm window ends at the job's 90 minutes, however long it may listen", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    listenMinutes: 10,
    // A few seconds left of the job's 90 minutes; the run's 60 are long gone, which the first task doesn't mind.
    jobStartedAt: Date.now() - 90 * 60_000 + 6000,
    claude: { tasks: { plan: { reply: "Planned." } } },
  });

  await job.begin();
  const before = Date.now();
  const run = await job.run();

  assert.equal(run.code, 0, run.output);
  assert.ok(Date.now() - before < 15_000, "the window closed at the job's cap");
  assert.deepEqual(world.gh.replies(7), ["Planned."]);
});
