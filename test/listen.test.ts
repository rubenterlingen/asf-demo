// Talking to a working run (Q215–Q220, Q240): the runner polls the run's subjects while a task
// works, shows 👀 on a person's new entry, sorts it with one short agent call, and continues,
// redirects or stops the run; and a ticket's run reviews its PR when the PR's head moved.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { REPO, World } from "./support/world.ts";

let world: World;
let hung: string;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
  hung = join(world.dir, "hung");
});
afterEach(async () => {
  // A stopped agent the run went on without: on a runner, the job's end kills it.
  if (existsSync(hung)) {
    try {
      process.kill(Number(readFileSync(hung, "utf8")));
    } catch {
      // Already gone.
    }
  }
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

/** The runs a run's end started, as `#<number> try <n>`. */
const started = () =>
  world.gh.workflowRuns.map((run) => `#${run.inputs.number ?? ""} try ${run.inputs.try ?? ""}`);

/** Whether a working comment on `number` ever held `text`, as the run rewrote it. */
const seenWorking = (number: number, text: string, seen: string[]) => () => {
  seen.push(...world.gh.checklists(number));
  return seen.some((c) => c.includes(text));
};

test("a working ticket run hears a person's new entries on the ticket and its PR: 👀 once each, and continue leaves them for the next task", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");
  pr.closes.push(7);
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  const sorted = join(world.dir, "sorted");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    claude: {
      tasks: {
        plan: { pauseUntil: { started: paused, release }, reply: "Planned." },
        classify: { verdict: "continue", promptLog: sorted },
        "comment-response": { reply: "Noted." },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "the plan to start");
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  const onPr = world.gh.comment(8, "ruben", "Keep the old name.");
  world.gh.comment(7, "stranger", "Do something else.");
  world.gh.comment(7, BOT_LOGIN, "A reply of the factory's own.");
  const working: string[] = [];
  const both = () => {
    working.push(...world.gh.checklists(7));
    return working.some((c) => c.split("continuing").length > 2);
  };
  const heard = await until(both, "both entries heard").catch((error: unknown) => error);
  writeFileSync(release, "");
  const run = await running;
  assert.equal(heard, undefined, run.output);
  await job.end();

  assert.equal(run.code, 0, run.output);
  const lines = working.find((c) => c.split("continuing").length > 2) ?? "";
  assert.match(
    lines,
    /- \[ruben's comment\]\(.+#issuecomment-\d+\) at \d\d:\d\d UTC: continuing, picked up after Plan/,
  );
  const prompts = readFileSync(sorted, "utf8");
  assert.equal(prompts.split("You're sorting").length - 1, 2, "one call per entry");
  assert.match(prompts, /Also make it red\./);
  assert.match(prompts, /Keep the old name\./);
  assert.doesNotMatch(prompts, /Do something else|A reply of the factory's own/);
  assert.deepEqual(
    world.gh.reactions.filter((r) => r.content === "eyes").map((r) => r.id),
    [asked.id, onPr.id].sort((a, b) => a - b),
  );
  assert.ok(world.gh.notModified.length > 0, "the polls asked with ETags");
  // Continue: the PR's entry went to a comment response at the boundary, the ticket's to a run of its own.
  assert.deepEqual(world.gh.replies(7), ["A reply of the factory's own.", "Planned."]);
  assert.deepEqual(world.gh.replies(8), ["Noted."]);
  assert.deepEqual(started(), ["#7 try 1"]);
});

test("a redirect stops the task at work, which pushes nothing, and the run goes on with plan, told what stopped", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const planPrompt = join(world.dir, "plan-prompt");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    // A run that never hears the entry ends instead of hanging the test.
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: { commit: { file: "page.md", content: "A page" }, hangAfter: hung },
        classify: { verdict: "redirect" },
        plan: { promptLog: planPrompt, reply: "Back to the plan: red it is." },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  const redirect = world.gh.comment(7, "ruben", "Wait, make it red instead.");
  const working: string[] = [];
  await until(seenWorking(7, "⏹", working), "the stopped step");
  const run = await running;
  const state = job.state as { done: { task: string; stopped?: boolean }[] };
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(
    state.done.map((d) => `${d.task}${d.stopped ? " stopped" : ""}`),
    ["implement stopped", "plan"],
  );
  const list = working.find((c) => c.includes("⏹")) ?? "";
  assert.match(
    list,
    /^- ⏹ Implement: stopped by \[ruben's comment\]\(.+\) at \d\d:\d\d UTC, which redirected it$/m,
  );
  assert.match(list, /UTC: redirected: Implement stopped$/m);
  assert.match(
    readFileSync(planPrompt, "utf8"),
    new RegExp(
      `Implement, which stopped before it finished, and pushed nothing, when ruben wrote ${redirect.url}`,
    ),
  );
  assert.ok(!(world.filesOn("agent/7") ?? []).includes("page.md"), "the stopped task pushed nothing");
  assert.deepEqual(world.gh.replies(7), ["Back to the plan: red it is."]);
  assert.equal(world.gh.reactions.filter((r) => r.id === redirect.id).length, 1);
});

test("a stop ends the run with a reply saying where it got to, and starts nothing else", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    // A run that never hears the entry ends instead of hanging the test.
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: { commit: { file: "page.md", content: "A page" }, hangAfter: hung },
        classify: { verdict: "stop" },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  world.gh.comment(7, "ruben", "Stop, we're dropping this.");
  const run = await running;
  const state = job.state as { end: { kind: string } };
  const end = await job.end();

  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.equal(state.end.kind, "stopped");
  const [reply = ""] = world.gh.replies(7);
  assert.match(
    reply,
    /^I've stopped, as ruben asked\. Where the run got to:\n\n- ⏹ Implement: stopped by .+, which stopped the run\n\n- .+: stopping the run: Implement stopped$/,
  );
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.subject(7).labels, ["agent"]);
  assert.deepEqual(started(), []);
  assert.ok(!(world.filesOn("agent/7") ?? []).includes("page.md"));
});

test("a ticket's run reviews its PR when the PR's head moved since the factory's last review, and not when it didn't", async () => {
  for (const moved of [true, false]) {
    world.branch(`agent/${moved ? "7" : "9"}`);
    const number = moved ? 7 : 9;
    world.gh.addSubject(number, "ticket").labels.push("agent");
    const pr = world.gh.addSubject(number + 1, "pr", `agent/${String(number)}`);
    pr.labels.push("agent");
    pr.closes.push(number);
    world.gh.review(number + 1, BOT_LOGIN, "No findings.").commit = moved ? "pushed-over" : pr.headOid;

    const { run } = await world
      .job({
        number,
        task: "plan",
        claude: {
          tasks: { plan: { reply: "Planned." }, review: { review: { body: "Still fine.", comments: [] } } },
        },
      })
      .all();

    assert.equal(run.code, 0, run.output);
    assert.deepEqual(
      world.gh.appReviews(number + 1).map((r) => r.review),
      moved ? [" No findings.", "COMMENT Still fine."] : [" No findings."],
      REPO,
    );
  }
});
