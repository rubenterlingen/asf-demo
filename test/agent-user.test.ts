// The agent's own OS user (Q200, Q228): on a runner, the agent's CLI runs as `factory-agent`, without
// sudo and without the runner's tokens, in a home of its own; the run shares its checkout and its
// files with that user, and ends every process of the user's after each task, so a stopped agent
// that doesn't exit is killed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { APP_KEYS } from "./support/fake-github.ts";
import { JIRA_TOKEN } from "./support/fake-jira.ts";
import { hostGitEnv } from "../lib/agent-user.ts";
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
  // After the task, before its delivery; and End's, before it ends the run, for the plan's user too.
  assert.deepEqual(
    calls.filter((c) => c.includes("pkill")),
    ["-n pkill -KILL -u factory-agent", "-n pkill -KILL -u factory-agent", "-n pkill -KILL -u factory-plan"],
  );
  const shared = job.sudoLog("setfacl");
  for (const path of [job.checkout, home]) assert.ok(shared.includes(path), `${path} is shared`);
  assert.match(shared, /u:factory-agent:rwX/);
});

test("factory:setup runs as the agent user, through sudo and never as the runner, in the agent's home and without the factory's secrets", async () => {
  world.gh.addSubject(7, "ticket");
  const dump = join(world.dir, "setup-env.json");
  world.commitToMain({
    "package.json": JSON.stringify({
      name: "portfolio",
      packageManager: "npm@10.9.2",
      scripts: {
        "factory:setup": `node -e "require('fs').writeFileSync(process.argv[1], JSON.stringify({ home: process.env.HOME, names: Object.keys(process.env) }))" ${dump}`,
      },
    }),
  });
  const job = world.job({ number: 7, agentUser: true, claude: { reply: "Done." } });

  const { begin, run } = await job.all();

  assert.equal(begin.code, 0, begin.output);
  assert.equal(run.code, 0, run.output);
  const calls = job.sudoLog("calls").split("\n").filter(Boolean);
  const setup = calls.filter((c) => c.includes("factory:setup"));
  assert.equal(setup.length, 1);
  assert.match(
    setup[0] ?? "",
    /^-n -u factory-agent -- env HOME=\S+ PATH=\S+ env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm run factory:setup$/,
  );
  const seen = JSON.parse(readFileSync(dump, "utf8")) as { home: string; names: string[] };
  assert.equal(seen.home, join(job.agentDir, "home"));
  for (const name of ["FACTORY_APP_PRIVATE_KEY", "FACTORY_ACTIONS_TOKEN", "JIRA_API_TOKEN", "GH_TOKEN"])
    assert.ok(!seen.names.includes(name), `${name} stays with the runner`);
});

test("no token the factory's tools write with is anywhere the agent can read: its MCP config, its environment or its folder", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const seen = join(world.dir, "env");
  const out = join(world.dir, "tools.json");
  const job = world.job({
    number: 7,
    task: "plan",
    agentUser: true,
    claude: {
      tasks: {
        plan: { envLog: seen, tools: { calls: [{ name: "reply", args: { text: "Planned." } }], out } },
      },
    },
  });

  const { run } = await job.all();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(world.gh.replies(7), ["Planned."], "the tools worked");
  // Every file in the agent's folder, its home and checkout among them, and what its CLI was started with.
  const files = readdirSync(job.agentDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const readable = [...files, seen].map((file) => readFileSync(file, "latin1")).join("\n");
  const env = JSON.parse(readFileSync(seen, "utf8")) as { names: string[] };
  assert.ok(!env.names.some((name) => name.startsWith("FACTORY_TOOLS")), "no tool server's variables");
  // None of the App's tokens is there as it is: the agent's own git credential, which only reads
  // the repo, is in its git config as git's basic header.
  const tokens = [...world.gh.tokens.keys()];
  assert.ok(tokens.length > 2);
  for (const token of tokens) {
    const held = new RegExp(`${token}(?![0-9])`).test(readable);
    assert.equal(
      held,
      false,
      `${token} (${JSON.stringify(world.gh.tokenPermissions.get(token))}) is readable`,
    );
  }
  assert.ok(!readable.includes(JIRA_TOKEN), "no Jira token");
  assert.ok(!readable.includes(APP_KEYS.privateKey.split("\n")[1] ?? "-"), "no App key");
});

test("git as the runner in the agent's checkout runs no fsmonitor, hook or credential helper its config names, included or not", () => {
  const repo = join(world.dir, "checkout");
  const marker = join(world.dir, "marker");
  const script = join(world.dir, "planted.sh");
  writeFileSync(script, `#!/bin/sh\necho "ran: $0 $*" >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  const git = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync("git", ["-C", repo, ...args], {
      env: { PATH: process.env.PATH, HOME: world.dir, ...env },
      input: "protocol=https\nhost=example.com\n\n",
      encoding: "utf8",
    });
  execFileSync("git", ["init", "-q", repo]);
  const included = join(world.dir, "included.gitconfig");
  writeFileSync(included, `[core]\n\tfsmonitor = ${script}\n[credential]\n\thelper = !${script}\n`);
  const hooks = join(world.dir, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "post-index-change"), `#!/bin/sh\n"${script}" hook\n`, { mode: 0o755 });
  const planted: [string, string][] = [
    ["include.path", included],
    ["core.hooksPath", hooks],
  ];
  for (const [key, value] of planted) execFileSync("git", ["-C", repo, "config", key, value]);
  writeFileSync(join(repo, "page.md"), "A page");

  // The planted config runs as it is meant to without the runner's environment for it.
  git({}, "add", "page.md");
  assert.match(existsSync(marker) ? readFileSync(marker, "utf8") : "", /ran: .* hook/, "the plant works");
  const runner = hostGitEnv(join(world.dir, "host-gitconfig"));
  git(runner, "rm", "-q", "--cached", "page.md");
  rmSync(marker);

  for (const args of [["status"], ["add", "page.md"], ["credential", "fill"]]) git(runner, ...args);
  assert.equal(
    git(runner, "config", "user.name").stdout.trim(),
    "factory",
    "the runner's identity, not the agent's",
  );
  assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : "", "");
});

test("no git process runs as the runner with the agent's checkout as its repo through a full task, whatever the agent planted; the runner's own clone's git stays the runner's", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const marker = join(world.dir, "marker");
  const job = world.job({
    number: 7,
    task: "plan",
    agentUser: true,
    claude: {
      commit: { file: "page.md", content: "A page" },
      // Filters, an external diff, a pager, an ssh command and an askpass, with a changed file
      // for a filter to clean.
      plant: { marker },
      leave: { file: "page.md", content: "A changed page" },
      reply: "Planned.",
    },
  });

  const { run } = await job.all();

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(world.gh.replies(7), ["Planned."]);
  assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : "", "");
  const home = join(job.agentDir, "home");
  const repo = join(job.runner, "temp", "factory-repo");
  const calls = world.gitCalls().map(({ home: as, cwd, args }) => ({ as, cwd, args }));
  const inCheckout = calls.filter(
    ({ cwd, args }) => cwd.startsWith(job.checkout) || args.includes(job.checkout),
  );
  assert.ok(inCheckout.length > 5, "Sandcastle and the runner read the checkout");
  assert.deepEqual(
    inCheckout.filter(({ as }) => as !== home),
    [],
    "every git in the agent's checkout ran as the agent",
  );
  const inClone = calls.filter(({ cwd }) => cwd.startsWith(repo));
  assert.ok(inClone.length > 0);
  assert.deepEqual(
    inClone.filter(({ as }) => as === home),
    [],
    "the runner's own clone's git ran as the runner",
  );
});

test("a plan beside a task runs as factory-plan, in its own folder and home, from the run's start commit: nothing of the agent's, and it all goes after", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const hung = join(world.dir, "hung");
  const seen = join(world.dir, "beside-env");
  const listed = join(world.dir, "beside-files");
  const job = world.job({
    number: 7,
    task: "implement",
    agent: "copilot",
    pollMs: 200,
    agentMinutes: 0.5,
    agentUser: true,
    claude: {
      tasks: {
        implement: { leave: { file: "draft.md", content: "Half done" }, hangAfter: hung },
        "plan-beside": {
          envLog: seen,
          listFiles: listed,
          reply: "Stopping.",
          direct: { stop: true },
        },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  world.gh.comment(7, "ruben", "Stop, we're dropping this.");
  const run = await running;

  assert.equal(run.code, 0, run.output);
  const { home, cwd, names } = JSON.parse(readFileSync(seen, "utf8")) as {
    home: string;
    cwd: string;
    names: string[];
  };
  assert.equal(home, join(job.planDir, "home"));
  assert.ok(cwd.startsWith(join(job.planDir, "plan-beside-")), cwd);
  assert.ok(names.includes("COPILOT_GITHUB_TOKEN"), "its login");
  assert.ok(existsSync(join(home, ".copilot", "copilot-instructions.md")), "its own instructions");
  assert.deepEqual(
    readFileSync(listed, "utf8").split("\n").filter(Boolean),
    ["README.md"],
    "the start commit's files alone",
  );
  assert.equal(existsSync(cwd), false, "its folder goes after it decided");
  assert.deepEqual(
    readdirSync(join(job.runner, "temp", "factory-tasks")).filter((d) => d.startsWith("beside-")),
    [],
    "its journal goes too",
  );
  const calls = job.sudoLog("calls");
  assert.match(
    calls,
    /-n -u factory-plan --preserve-env=COPILOT_GITHUB_TOKEN\S* -- env HOME=\S+ PATH=\S+ copilot /,
  );
  assert.doesNotMatch(calls, /cp -a/, "no copy of the live checkout");
  assert.match(calls, /-n pkill -KILL -u factory-plan/);
  // Its folder is shared with factory-plan alone; the agent's MCP config with factory-agent alone.
  const shared = job.sudoLog("setfacl").split("\n");
  assert.ok(
    shared.some((l) => l.includes("u:factory-plan:") && l.includes(join(job.planDir, "plan-beside-"))),
  );
  assert.ok(!shared.some((l) => l.includes("u:factory-agent:") && l.includes(job.planDir)));
  assert.ok(!shared.some((l) => l.includes("u:factory-plan:") && l.includes(job.agentDir)));
  // Every git in its copy, Sandcastle's own among them, ran as factory-plan.
  const inCopy = world.gitCalls().filter(({ cwd: at }) => at.startsWith(join(job.planDir, "plan-beside-")));
  assert.ok(inCopy.length > 0, "Sandcastle read its copy");
  assert.deepEqual(
    inCopy.filter((c) => c.home !== home),
    [],
  );
});

test("a plan beside answers when an earlier plan left files of its user's in its home, which the runner can't share again", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const hung = join(world.dir, "hung");
  const job = world.job({
    number: 7,
    task: "implement",
    agent: "copilot",
    pollMs: 200,
    agentMinutes: 0.5,
    agentUser: true,
    claude: {
      tasks: {
        implement: { hangAfter: hung },
        "plan-beside": { reply: "Going well.", direct: { stop: true } },
      },
    },
  });
  // What the plan before it left: a cache its own user owns.
  mkdirSync(join(job.planDir, "home", ".cache"), { recursive: true });
  writeFileSync(join(job.planDir, "home", ".cache", ".not-the-runners"), "");

  await job.begin();
  const running = job.run();
  await until(() => existsSync(hung), "implement to start");
  world.gh.comment(7, "ruben", "How is it going?");
  const run = await running;

  assert.equal(run.code, 0, run.output);
  assert.doesNotMatch(run.output, /The plan beside the task failed/);
  assert.ok(
    world.gh.replies(7).some((r) => r.includes("Going well.")),
    run.output,
  );
});

test("a plan beside whose time is up is killed at once with pkill -u factory-plan, while the task works on", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  // Its time takes in making its copy and starting its agent, however slow the machine: what's
  // timed is only when it's killed, after it.
  const besideMs = 12_000;
  const paused = join(world.dir, "paused");
  const release = join(world.dir, "release");
  const hung = join(world.dir, "beside-hung");
  const job = world.job({
    number: 7,
    task: "implement",
    pollMs: 200,
    besideMs,
    agentUser: true,
    claude: {
      tasks: {
        implement: { pauseUntil: { started: paused, release } },
        "plan-beside": { hangAfter: hung, ignoreStop: true },
        plan: { reply: "Planned." },
      },
    },
  });

  await job.begin();
  const running = job.run();
  await until(() => existsSync(paused), "implement to start");
  const asked = world.gh.comment(7, "ruben", "Also make it red.");
  await until(() => world.gh.reactions.some((r) => r.id === asked.id), "the entry heard");
  // The plan beside starts now: its time runs from here.
  const heardAt = Date.now();
  const started = await until(() => existsSync(hung), "the plan beside to start").catch((e: unknown) => e);
  const pid = Number(existsSync(hung) ? readFileSync(hung, "utf8") : "0");
  await until(() => !alive(pid), "the plan beside to end").catch(() => undefined);
  // At its time, not 2 s later, when a stopped agent's time to exit by itself is up.
  const killedAfter = Date.now() - heardAt;
  writeFileSync(release, "");
  const run = await running;
  await job.end();

  assert.equal(started, undefined, run.output);
  assert.ok(killedAfter < besideMs + 1300, `killed after ${String(killedAfter)} ms`);
  assert.equal(run.code, 0, run.output);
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
        "plan-beside": { reply: "Stopping.", direct: { stop: true } },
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

for (const agentUser of [true, false]) {
  test(`the run pushes the agent's commits as it made them, through a bundle its own git writes${agentUser ? "" : " (no agent user)"}`, async () => {
    world.gh.addSubject(7, "ticket").labels.push("agent");
    const job = world.job({
      number: 7,
      task: "plan",
      agentUser,
      claude: {
        commit: [
          { file: "page.md", content: "A page" },
          { file: "style.css", content: "p {}" },
        ],
        reply: "Planned.",
      },
    });

    const { run } = await job.all();

    assert.equal(run.code, 0, run.output);
    const log = execFileSync("git", ["-C", world.origin, "log", "--format=%s", "agent/7"], {
      encoding: "utf8",
    });
    assert.deepEqual(log.trim().split("\n").slice(0, 2), ["Add style.css", "Add page.md"]);
    const calls = agentUser ? job.sudoLog("calls") : "";
    if (agentUser)
      assert.match(calls, / git -C \S+ bundle create -q - /, "the agent's own git writes the bundle");
    assert.doesNotMatch(calls, / archive /);
  });
}

test("the agent's planted git config runs nothing as the runner in Sandcastle's own git calls for its next task either", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const marker = join(world.dir, "marker");
  const job = world.job({
    number: 7,
    task: "plan",
    agentUser: true,
    pollMs: 200,
    listenMinutes: 0.2,
    // The next task's Sandcastle reads the checkout as this one left it.
    claude: { commit: { file: "page.md", content: "A page" }, plant: { marker }, reply: "Planned." },
  });

  await job.begin();
  const running = job.run();
  // Once the plan has ended, so the comment starts the next task.
  await until(
    () => ((job.state as { done?: unknown[] } | undefined)?.done ?? []).length === 1,
    "the plan's end",
  );
  world.gh.comment(7, "ruben", "One more thing: make it red.");
  const run = await running;

  assert.equal(run.code, 0, run.output);
  assert.deepEqual(world.gh.replies(7), ["Planned.", "Planned."], "two tasks ran");
  assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : "", "");
});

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
        "plan-beside": { reply: "Stopping.", direct: { stop: true } },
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
        "plan-beside": { reply: "Stopping.", direct: { stop: true } },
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
