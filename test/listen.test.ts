// Talking to a working run (Q215, Q219, Q240, Q272–Q277): the runner polls the run's subjects
// while a task works and shows 👀 on a person's new entry; beside implement or review, a plan
// answers it and carries on, redirects implement or stops the run; input at a boundary starts plan;
// and a ticket's run reviews its PR when the PR's head moved.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { AgentName } from "../lib/agent.ts";
import type { Scenario } from "./support/fake-claude.ts";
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

/** Whether process `pid` is alive. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

/** A run on ticket 7 whose implement waits for `release`, with `beside` as the plan beside it. */
function pausedImplement(
  beside: Scenario,
  extra: {
    pollMs?: number;
    besideMs?: number;
    plan?: Scenario;
    agent?: AgentName;
    besideEffort?: string;
  } = {},
) {
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: extra.pollMs ?? 200,
    ...(extra.besideMs ? { besideMs: extra.besideMs } : {}),
    ...(extra.agent ? { agent: extra.agent } : {}),
    ...(extra.besideEffort ? { besideEffort: extra.besideEffort } : {}),
    claude: {
      tasks: {
        implement: { pauseUntil: { started: paused, release } },
        "plan-beside": beside,
        plan: extra.plan ?? { reply: "Planned." },
      },
    },
  });
  return { job, paused, release };
}

test("beside implement, a plan answers a person's new entries on the ticket and its PR, one subject at a time, and its note goes to the next task", async () => {
  world.branch("agent/7");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");
  pr.closes.push(7);
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  const heard = join(world.dir, "heard");
  const planPrompt = join(world.dir, "plan-prompt");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    claude: {
      tasks: {
        implement: { pauseUntil: { started: paused, release } },
        "plan-beside": { promptLog: heard, reply: "Noted.", direct: { carry_on: "Keep the old name." } },
        plan: { promptLog: planPrompt, reply: "Planned." },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  const onPr = world.gh.comment(8, "ruben", "Keep the old name.");
  world.gh.comment(7, "stranger", "Do something else.");
  world.gh.comment(7, BOT_LOGIN, "A reply of the factory's own.");
  const working: string[] = [];
  const both = () => {
    working.push(...world.gh.checklists(7));
    return working.some((c) => c.split("after this implement").length > 2);
  };
  const decided = await until(both, "both plans' decisions").catch((error: unknown) => error);
  writeFileSync(release, "");
  const run = await running;
  const state = job.state as { done: { task: string }[] };
  assert.equal(decided, undefined, run.output);
  await job.end();

  assert.equal(run.code, 0, run.output);
  const lines = working.find((c) => c.split("after this implement").length > 2) ?? "";
  assert.match(lines, /- \[ruben's comment\]\(.+#issuecomment-\d+\) at \d\d:\d\d UTC: after this implement/);
  const prompts = readFileSync(heard, "utf8");
  assert.equal(prompts.split("You're hearing").length - 1, 2, "one plan per subject");
  assert.match(prompts, /Also make it red\./);
  assert.match(prompts, /Keep the old name\./);
  assert.doesNotMatch(
    prompts,
    /<entry[^>]*>\s*Do something else|<entry[^>]*>\s*A reply of the factory's own/,
  );
  assert.deepEqual(
    // The ticket and its PR are polled side by side, so their 👀 land in either order.
    world.gh.reactions
      .filter((r) => r.content === "eyes")
      .map((r) => r.id)
      .sort((a, b) => a - b),
    [asked.id, onPr.id].sort((a, b) => a - b),
  );
  assert.ok(world.gh.notModified.length > 0, "the polls asked with ETags");
  assert.equal(world.gh.replies(8)[0], "Noted.", "the PR's entry is answered on the PR");
  assert.ok(world.gh.replies(7).includes("Noted."));
  // The notes start plan at the boundary, which gets them.
  assert.deepEqual(
    state.done.map((d) => d.task),
    ["implement", "plan"],
  );
  assert.match(readFileSync(planPrompt, "utf8"), /Keep the old name\./);
});

test("a plan's redirect_implement stops implement, parks its work on agent/<key>-wip, and restarts implement with the instruction", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const implementPrompt = join(world.dir, "implement-prompt");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: {
          promptLog: implementPrompt,
          commit: { file: "page.md", content: "A page" },
          leave: { file: "notes.md", content: "Half a thought" },
          pr: "A red page\n\nCloses #7",
          hangOnce: hung,
        },
        "plan-beside": {
          reply: "Red it is: implement starts again.",
          direct: { redirect_implement: "Make the page red." },
        },
        review: { review: { body: "Fine.", comments: [] } },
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
    ["implement stopped", "implement", "review"],
  );
  const list = working.find((c) => c.includes("⏹")) ?? "";
  assert.match(
    list,
    /^- ⏹ Implement: stopped by \[ruben's comment\]\(.+\) at \d\d:\d\d UTC, which redirected it$/m,
  );
  assert.match(list, /UTC: redirected implement$/m);
  const prompts = readFileSync(implementPrompt, "utf8");
  assert.match(
    prompts,
    new RegExp(
      `Implement, which stopped before it finished when ruben wrote ${redirect.url}: its work so far is on the branch \`agent/7-wip\`\\.\\n\\nThe instruction, from the plan that answered: Make the page red\\.`,
    ),
  );
  // Its commits, and a WIP commit of what it left uncommitted.
  assert.deepEqual(world.filesOn("agent/7-wip")?.sort(), ["README.md", "notes.md", "page.md"]);
  assert.deepEqual(world.filesOn("agent/7")?.sort(), ["README.md", "page.md"], "the restart's own work");
  assert.equal(world.gh.replies(7)[0], "Red it is: implement starts again.");
  assert.equal(world.gh.reactions.filter((r) => r.id === redirect.id).length, 1);
});

test("a plan's stop ends the run's work with a reply saying where it got to, and starts nothing else", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: { commit: { file: "page.md", content: "A page" }, hangAfter: hung },
        "plan-beside": { reply: "Stopping here.", direct: { stop: true } },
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
  const [answer, reply = ""] = world.gh.replies(7);
  assert.equal(answer, "Stopping here.");
  assert.match(
    reply,
    /^I've stopped, as ruben asked\. Implement's work so far is on the branch `agent\/7-wip`\. Where the run got to:\n\n- ⏹ Implement: stopped by .+, which stopped the run\n\n- .+: stopped$/,
  );
  assert.deepEqual(world.gh.working(7), []);
  assert.deepEqual(world.gh.subject(7).labels, ["agent"]);
  assert.deepEqual(started(), []);
  assert.equal(world.filesOn("agent/7"), undefined);
  assert.deepEqual(world.filesOn("agent/7-wip")?.sort(), ["README.md", "page.md"]);
});

test("a redirect that stops implement with no work yet pushes nothing, and the restart is told so", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const implementPrompt = join(world.dir, "implement-prompt");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: { promptLog: implementPrompt, hangOnce: hung },
        "plan-beside": { reply: "Red it is.", direct: { redirect_implement: "Make it red." } },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  const redirect = world.gh.comment(7, "ruben", "Wait, make it red instead.");
  const run = await running;
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.match(
    readFileSync(implementPrompt, "utf8"),
    new RegExp(
      `Implement, which stopped before it finished, and pushed nothing, when ruben wrote ${redirect.url}`,
    ),
  );
  assert.equal(world.filesOn("agent/7-wip"), undefined);
});

for (const agent of ["claude", "copilot"] as const) {
  test(`a plan beside a task has its own bearer, effort and throwaway copy of the checkout: nothing it writes is kept (${agent})`, async () => {
    const args = join(world.dir, "beside-args");
    const env = join(world.dir, "beside-env");
    const calls = join(world.dir, "beside-calls");
    const { job, paused, release } = pausedImplement(
      {
        argsLog: args,
        envLog: env,
        commit: { file: "beside.md", content: "Kept nowhere" },
        tools: { calls: [{ name: "hand_off", args: { task: "implement" } }], out: calls },
        reply: "Noted.",
        direct: { carry_on: "" },
      },
      { agent, besideEffort: "low" },
    );

    await job.begin();
    const running = job.run();
    await until(() => existsSync(paused), "implement to start");
    world.gh.comment(7, "ruben", "Why red?");
    const working: string[] = [];
    const decided = await until(seenWorking(7, "UTC: answered", working), "the plan's answer").catch(
      (error: unknown) => error,
    );
    writeFileSync(release, "");
    const run = await running;
    await job.end();

    assert.equal(decided, undefined, run.output);
    assert.equal(run.code, 0, run.output);
    const flags = readFileSync(args, "utf8");
    assert.match(flags, /--effort low|"low"/, "its own effort");
    const config = /--(?:additional-)?mcp-config '?@?([^' ]+)/.exec(flags)?.[1] ?? "";
    assert.ok(config.startsWith(join(job.planDir, "plan-beside-")), config);
    const { cwd } = JSON.parse(readFileSync(env, "utf8")) as { cwd: string };
    assert.ok(cwd.startsWith(join(job.planDir, "plan-beside-")), cwd);
    assert.equal(existsSync(cwd), false, "its folder goes once it decided");
    const [handOff] = JSON.parse(readFileSync(calls, "utf8")) as { content: { text: string }[] }[];
    assert.match(
      handOff?.content[0]?.text ?? "",
      /Beside a working task, plan's writes are reply, write_plan and direct_run/,
    );
    assert.equal(world.filesOn("agent/7"), undefined, "its commit went with its copy");
  });
}

test("on a PR whose branch the factory didn't make, the runner pushes nothing there: not after a task that commits, nor one that fails, nor its -wip when a plan stops it", async () => {
  world.branch("feature");
  for (const end of ["success", "failed", "stopped"] as const) {
    world.gh.subjects.clear();
    world.gh.addSubject(8, "pr", "feature").labels.push("agent:review");
    const paused = join(world.dir, `paused-${end}`);
    const release = join(world.dir, `release-${end}`);
    const job = world.job({
      number: 8,
      task: "review",
      pollMs: 200,
      claude: {
        tasks: {
          review: {
            commit: { file: "fix.md", content: "A fix" },
            ...(end === "stopped" ? { pauseUntil: { started: paused, release } } : {}),
            ...(end === "failed" ? { complete: false } : { reply: "Reviewed." }),
          },
          "plan-beside": { reply: "Stopping.", direct: { stop: true } },
        },
      },
    });
    await job.begin();
    const running = job.run();
    if (end === "stopped") {
      await until(() => existsSync(paused), "review to start");
      world.gh.comment(8, "ruben", "Stop, we're dropping this.");
      await until(() => world.gh.replies(8).includes("Stopping."), "the plan's stop").catch(() => undefined);
      writeFileSync(release, "");
    }
    const run = await running;
    await job.end();

    assert.deepEqual(world.filesOn("feature"), ["README.md", "branch.txt"], `${end}: ${run.output}`);
    assert.equal(world.filesOn("feature-wip"), undefined, end);
    assert.equal(world.filesOn("agent/8-wip"), undefined, end);
  }
});

test("a plan beside that replies without direct_run is carry_on: the entry gets its answered line, and the run goes on", async () => {
  const { job, paused, release } = pausedImplement({ reply: "Hm." });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "Also make it red.");
  const working: string[] = [];
  const heard = await until(seenWorking(7, "UTC: answered", working), "the plan's line").catch(
    (error: unknown) => error,
  );
  writeFileSync(release, "");
  const run = await running;
  await job.end();
  assert.equal(heard, undefined, run.output);
  assert.equal(run.code, 0, run.output);
});

test("a plan beside that times out without a reply gives its entries back: the next plan beside gets them, and after a second miss the boundary's plan; no line says answered", async () => {
  const heard = join(world.dir, "heard");
  const planPrompt = join(world.dir, "plan-prompt");
  const { job, paused, release } = pausedImplement(
    // The first times out without a reply; the second ends without one.
    { promptLog: heard, hangOnce: hung },
    // Time for the first to start, however slow the machine, before its time runs out.
    { besideMs: 6000, plan: { promptLog: planPrompt, reply: "Red it is." } },
  );
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  const twice = await until(
    () => existsSync(heard) && readFileSync(heard, "utf8").split("You're hearing").length > 2,
    "a second plan beside",
  ).catch((error: unknown) => error);
  // The second plan beside ends at once: its copy goes when it's over, before implement ends.
  const over = await until(
    () =>
      !existsSync(job.planDir) || !readdirSync(job.planDir).some((name) => name.startsWith("plan-beside-")),
    "the second plan beside to end",
  ).catch((error: unknown) => error);
  writeFileSync(release, "");
  const run = await running;
  const state = job.state as { done: { task: string }[] };
  await job.end();

  assert.equal(twice, undefined, run.output);
  assert.equal(over, undefined, run.output);
  assert.equal(run.code, 0, run.output);
  for (const prompt of readFileSync(heard, "utf8").split("You're hearing").slice(1))
    assert.match(prompt, /Also make it red\./);
  assert.deepEqual(
    state.done.map((d) => d.task),
    ["implement", "plan"],
  );
  assert.match(readFileSync(planPrompt, "utf8"), new RegExp(asked.url));
  assert.ok(
    !world.gh.checklists(7).some((c) => c.includes("UTC: answered")),
    "never answered without a reply",
  );
  assert.deepEqual(world.gh.replies(7), ["I've finished implementing this.", "Red it is."]);
});

test("a direct_run a plan beside made before its time ran out counts: its note goes to the next task, and its entries aren't asked again", async () => {
  const heard = join(world.dir, "heard");
  const planPrompt = join(world.dir, "plan-prompt");
  const { job, paused, release } = pausedImplement(
    { promptLog: heard, reply: "After this build.", direct: { carry_on: "Make it red." }, hangAfter: hung },
    // Time enough to direct the run, and then it hangs until its time runs out.
    { besideMs: 4000, plan: { promptLog: planPrompt, reply: "Planned." } },
  );
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "Also make it red.");
  const working: string[] = [];
  const decided = await until(seenWorking(7, "after this implement", working), "the plan's line").catch(
    (error: unknown) => error,
  );
  writeFileSync(release, "");
  const run = await running;
  await job.end();

  assert.equal(decided, undefined, run.output);
  assert.equal(readFileSync(heard, "utf8").split("You're hearing").length - 1, 1, "asked once");
  assert.match(readFileSync(planPrompt, "utf8"), /Make it red\./);
});

test("a carry_on note outlives a failed task: the next try's task gets it, from the working comment", async () => {
  const retryPrompt = join(world.dir, "retry-prompt");
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    claude: {
      tasks: {
        implement: { pauseUntil: { started: paused, release }, complete: false },
        "plan-beside": { reply: "After this build.", direct: { carry_on: "Make it red." } },
      },
    },
  });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "Also make it red.");
  const working: string[] = [];
  const decided = await until(seenWorking(7, "after this implement", working), "the plan's line").catch(
    (error: unknown) => error,
  );
  writeFileSync(release, "");
  const run = await running;
  await job.end();
  const retry = world.job({
    number: 7,
    task: null,
    try: 2,
    claude: { tasks: { implement: { promptLog: retryPrompt, reply: "Red it is." } } },
  });
  await retry.all();

  assert.equal(decided, undefined, run.output);
  assert.match(readFileSync(retryPrompt, "utf8"), /Make it red\./);
  assert.deepEqual(world.gh.replies(7), ["After this build.", "Red it is."]);
});

test("a carry_on note outlives a limit: the pause keeps it, and the plan that carries on gets it", async () => {
  const planPrompt = join(world.dir, "plan-prompt");
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    // Past the run's 60 minutes once implement ends: the run stops at that boundary.
    jobStartedAt: Date.now() - 61 * 60_000,
    claude: {
      tasks: {
        implement: { pauseUntil: { started: paused, release }, reply: "It's built." },
        "plan-beside": { reply: "After this build.", direct: { carry_on: "Make it red." } },
      },
    },
  });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "Also make it red.");
  const working: string[] = [];
  const decided = await until(seenWorking(7, "after this implement", working), "the plan's line").catch(
    (error: unknown) => error,
  );
  writeFileSync(release, "");
  const run = await running;
  await job.end();
  const pause = world.gh.subject(7).comments.find((c) => c.body.includes("I've stopped here"))?.body;
  const goOn = world.gh.comment(7, "ruben", "Go on.");
  const next = world.job({
    number: 7,
    task: null,
    event: { comment_id: goOn.id },
    claude: { tasks: { plan: { promptLog: planPrompt, reply: "Red it is." } } },
  });
  const { begin } = await next.all();
  const after = await world.route({ number: 7, event: "resume", action: null });

  assert.equal(decided, undefined, run.output);
  assert.match(pause ?? "", /factory-paused notes=Make%20it%20red/);
  assert.equal(after.routed?.step, undefined, "the plan answered the notes: they start nothing more");
  assert.match(begin.output, /Starting plan on .*#7/);
  assert.match(readFileSync(planPrompt, "utf8"), /Make it red\./);
});

test("input queued as implement ends reaches plan, before the review that follows, which then runs", async () => {
  const heard = join(world.dir, "heard");
  const besideStarted = join(world.dir, "beside-started");
  const besideGo = join(world.dir, "beside-go");
  const planPrompt = join(world.dir, "plan-prompt");
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    claude: {
      tasks: {
        implement: {
          pauseUntil: { started: paused, release },
          commit: { file: "page.md", content: "A page" },
          pr: "Add a page\n\nA page.",
        },
        "plan-beside": {
          promptLog: heard,
          pauseUntil: { started: besideStarted, release: besideGo },
          reply: "Noted.",
          direct: { carry_on: "" },
        },
        plan: { promptLog: planPrompt, reply: "Blue it is." },
        review: { review: { body: "No findings.", comments: [] } },
      },
    },
  });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "First thought.");
  await until(() => existsSync(besideStarted), "the plan beside to start");
  const later = world.gh.comment(7, "ruben", "Make it blue instead.");
  await until(() => world.gh.reactions.some((r) => r.id === later.id), "the second entry heard");
  // The plan beside answers only once implement's agent is gone: one that ended before, while
  // implement still worked, would hand the second entry to a next plan beside, which answers it.
  writeFileSync(release, "");
  const implementer = Number(readFileSync(paused, "utf8"));
  await until(() => !alive(implementer), "implement's agent to end");
  writeFileSync(besideGo, "");
  const run = await running;
  const state = job.state as { done: { task: string }[] };
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(
    state.done.map((d) => d.task),
    ["implement", "plan", "review"],
  );
  assert.match(readFileSync(planPrompt, "utf8"), new RegExp(later.url));
  assert.doesNotMatch(readFileSync(heard, "utf8"), /<entry[^>]*>\s*Make it blue/);
});

test("one plan at a time: entries in one poll go to one plan, and those that come while it works to the next, which sees them all", async () => {
  const heard = join(world.dir, "heard");
  const started = join(world.dir, "beside-started");
  const go = join(world.dir, "beside-go");
  const { job, paused, release } = pausedImplement(
    { promptLog: heard, pauseUntil: { started, release: go }, reply: "Noted.", direct: { carry_on: "" } },
    { pollMs: 1500 },
  );
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  world.gh.comment(7, "ruben", "First thought.");
  world.gh.comment(7, "ruben", "Second thought.");
  await until(() => existsSync(started), "the first plan to start");
  world.gh.comment(7, "ruben", "Third thought.");
  world.gh.comment(7, "ruben", "Fourth thought.");
  // Two polls while the first plan works: neither starts another.
  await new Promise((done) => setTimeout(done, 3500));
  const alone = readFileSync(heard, "utf8").split("You're hearing").length - 1;
  writeFileSync(go, "");
  const working: string[] = [];
  const decided = await until(
    () =>
      seenWorking(7, "Fourth thought", working)() || working.some((c) => c.split("UTC: answered").length > 2),
    "the second plan's line",
  ).catch((error: unknown) => error);
  writeFileSync(release, "");
  const run = await running;
  await job.end();

  assert.equal(decided, undefined, run.output);
  assert.equal(alone, 1, "one plan while it works");
  const [first = "", second = ""] = readFileSync(heard, "utf8").split("You're hearing").slice(1);
  assert.match(first, /First thought\.[\s\S]*Second thought\./);
  assert.doesNotMatch(first, /<entry[^>]*>\s*Third thought/);
  assert.match(second, /<entry[^>]*>\s*Third thought\.[\s\S]*<entry[^>]*>\s*Fourth thought\./);
  assert.doesNotMatch(second, /<entry[^>]*>\s*First thought/);
});

test("input while plan works waits for the boundary, where plan goes again with it", async () => {
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  const prompts = join(world.dir, "plan-prompts");
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const job = world.job({
    number: 7,
    task: "plan",
    pollMs: 200,
    claude: {
      tasks: { plan: { promptLog: prompts, pauseUntil: { started: paused, release }, reply: "Planned." } },
    },
  });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "the plan to start");
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  await until(() => world.gh.reactions.some((r) => r.id === asked.id), "the entry heard");
  writeFileSync(release, "");
  const run = await running;
  const state = job.state as { done: { task: string }[] };
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(
    state.done.map((d) => d.task),
    ["plan", "plan"],
  );
  const [, second = ""] = readFileSync(prompts, "utf8").split("You're grilling").slice(1);
  assert.match(second, new RegExp(asked.url));
  assert.deepEqual(world.gh.replies(7), ["Planned.", "Planned."]);
});

test("a poll whose read fails doesn't lose the entry: the next poll reads it again, with its 👀", async () => {
  const { job, paused, release } = pausedImplement({ reply: "Noted.", direct: { carry_on: "" } });
  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  let failed = 0;
  // The poll's read is a GraphQL call; its probes are REST GETs.
  world.gh.failCalls = (method, path) => {
    if (method !== "POST" || path !== "/graphql" || failed > 0) return false;
    failed++;
    return true;
  };
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  const working: string[] = [];
  const heard = await until(seenWorking(7, "UTC: answered", working), "the entry heard").catch(
    (error: unknown) => error,
  );
  writeFileSync(release, "");
  const run = await running;
  await job.end();
  assert.equal(heard, undefined, run.output);
  assert.equal(failed, 1, "a read failed");
  assert.deepEqual(
    world.gh.reactions.filter((r) => r.content === "eyes").map((r) => r.id),
    [asked.id],
  );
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
