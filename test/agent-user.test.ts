// The agent's own OS user (Q200, Q228): on a runner, the agent's CLI runs as `factory-agent`, without
// sudo and without the runner's tokens, in a home of its own; the run shares its checkout and its
// files with that user, and ends every process of the user's after each task, so a stopped agent
// that doesn't exit is killed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

/** Whether process `pid` is alive. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("the agent runs as its own OS user: through sudo, in its own home, with its CLI's login and none of the runner's tokens", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const seen = join(world.dir, "env");
  const job = world.job({
    number: 7,
    task: "plan",
    agentUser: true,
    claude: { tasks: { plan: { envLog: seen, reply: "Planned." } } },
  });

  const { begin, run, end } = await job.all();

  assert.equal(begin.code, 0, begin.output);
  assert.equal(run.code, 0, run.output);
  assert.equal(end.code, 0, end.output);
  assert.deepEqual(world.gh.replies(7), ["Planned."]);
  const env = JSON.parse(readFileSync(seen, "utf8")) as { names: string[]; home: string };
  assert.ok(env.names.includes("CLAUDE_CODE_OAUTH_TOKEN"));
  for (const name of [
    "FACTORY_APP_PRIVATE_KEY",
    "FACTORY_ACTIONS_TOKEN",
    "JIRA_API_TOKEN",
    "COPILOT_GITHUB_TOKEN",
  ])
    assert.ok(!env.names.includes(name), `${name} stays with the runner`);
  const home = join(job.agentDir, "home");
  assert.equal(env.home, home);
  // The skills and the git identity are in the agent's home.
  assert.ok(existsSync(join(home, ".claude", "CLAUDE.md")));
  const calls = job.sudoLog("calls").split("\n").filter(Boolean);
  assert.match(
    calls.find((c) => c.includes(" claude ")) ?? "",
    /^-n -u factory-agent --preserve-env=CLAUDE_CODE_OAUTH_TOKEN\S*HTTPS_PROXY\S*NO_PROXY\S*NODE_EXTRA_CA_CERTS,SSL_CERT_FILE -- env HOME=\S+ PATH=\S+ claude /,
  );
  // The runner reads the agent's checkout only through the agent's own git.
  assert.ok(
    calls.some((c) => c.startsWith(`-n -u factory-agent -- env HOME=${home} `) && c.includes(" git -C ")),
  );
  // After the task, before its delivery; and End's, before it ends the run.
  assert.deepEqual(
    calls.filter((c) => c.includes("pkill")),
    ["-n pkill -KILL -u factory-agent", "-n pkill -KILL -u factory-agent"],
  );
  const shared = job.sudoLog("setfacl");
  for (const path of [job.checkout, home]) assert.ok(shared.includes(path), `${path} is shared`);
  assert.match(shared, /u:factory-agent:rwX/);
});

test("a stopped agent that doesn't exit is killed with pkill -u factory-agent after the grace period", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const hung = join(world.dir, "hung");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    agentUser: true,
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
  const pid = Number(readFileSync(hung, "utf8"));
  world.gh.comment(7, "ruben", "Stop, we're dropping this.");
  const run = await running;
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.ok(!alive(pid), "the agent was killed");
  assert.equal((job.state as { end: { kind: string } }).end.kind, "stopped");
  assert.deepEqual(world.filesOn("agent/7-wip")?.sort(), ["README.md", "page.md"]);
});

for (const agentUser of [true, false]) {
  test(`what the agent writes in its git config and .gitattributes never runs as the runner, which pushes the agent's files to the real remote${agentUser ? "" : " (no agent user)"}`, async () => {
    world.gh.addSubject(7, "ticket").labels.push("agent");
    const marker = join(world.dir, "marker");
    const job = world.job({
      number: 7,
      task: "plan",
      agentUser,
      claude: {
        commit: { file: "page.md", content: "A page" },
        plant: { marker, sign: true },
        reply: "Planned.",
      },
    });

    const { begin, run, end } = await job.all();

    assert.equal(begin.code, 0, begin.output);
    assert.equal(run.code, 0, run.output);
    assert.equal(end.code, 0, end.output);
    assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : "", "");
    assert.deepEqual(world.filesOn("agent/7")?.sort(), [".gitattributes", "README.md", "page.md"]);
  });
}

test("a stopped agent's planted git config doesn't run as the runner either: its work goes to -wip, and its checkout back", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const marker = join(world.dir, "marker");
  const hung = join(world.dir, "hung");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    agentUser: true,
    claude: {
      tasks: {
        implement: {
          commit: { file: "page.md", content: "A page" },
          plant: { marker },
          leave: { file: "half.md", content: "Half" },
          hangAfter: hung,
        },
        classify: { verdict: "stop" },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  world.gh.comment(7, "ruben", "Stop, we're dropping this.");
  const run = await running;
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : "", "");
  assert.deepEqual(world.filesOn("agent/7-wip")?.sort(), [
    ".gitattributes",
    "README.md",
    "half.md",
    "page.md",
  ]);
  assert.equal(existsSync(join(job.checkout, "half.md")), false, "the checkout is back where the task began");
});

test("a -wip push that fails keeps the work on the runner and says so, never that nothing was pushed", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const hung = join(world.dir, "hung");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    agentMinutes: 0.5,
    claude: {
      tasks: {
        implement: { leave: { file: "half.md", content: "Half" }, hangAfter: hung },
        classify: { verdict: "stop" },
      },
    },
  });

  await job.begin();
  // The target repo refuses every push from now on.
  world.refusePushes();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  world.gh.comment(7, "ruben", "Stop, we're dropping this.");
  const run = await running;
  await job.end();

  assert.equal(run.code, 0, run.output);
  assert.equal(world.filesOn("agent/7-wip"), undefined);
  const reply = world.gh.replies(7).at(-1) ?? "";
  assert.match(
    reply,
    /I couldn't push Implement's stopped work: .+; it stays on the runner until the job ends\./,
  );
  assert.doesNotMatch(reply, /pushed nothing/);
  const repo = join(job.runner, "temp", "factory-repo");
  assert.deepEqual(
    execFileSync("git", ["-C", repo, "ls-tree", "--name-only", "agent/7-wip"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .sort(),
    ["README.md", "half.md"],
  );
});
