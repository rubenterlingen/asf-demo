// The sandbox route, end to end, in process: a signed webhook to the receiver, the subject's
// sandbox on the in-memory adapter, the agent's calls to the asf function over MCP-over-HTTP with
// the headers the sandbox's firewall adds, and the wrapper's post to the run's end.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { signPass, type Pass } from "../lib/pass.ts";
import { receive, receiveEnd, receiveTools, type ReceiverConfig } from "../lib/receiver.ts";
import { COPILOT_DUMMY, COPILOT_HOSTS, COPILOT_VERSION, IDLE_MS, PASS_MS } from "../lib/sandbox-route.ts";
import { readRunLog } from "../lib/tools/store.ts";
import { BOT_LOGIN, INSTALLATION_ID } from "./support/fake-github.ts";
import { FakeSandboxes, type FakeSandbox } from "./support/fake-sandbox.ts";
import { REPO, World } from "./support/world.ts";

const SECRET = "webhook-secret";
const PASS_KEY = "pass-key-for-tests";
const HOST = "asf.example";
const COPILOT_TOKEN = "copilot-real-token";
const DIR = "/vercel/sandbox/.asf";

let world: World;
let sandboxes: FakeSandboxes;
let config: ReceiverConfig;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
  sandboxes = new FakeSandboxes();
  const base = world.receiverConfig(SECRET);
  config = {
    ...base,
    env: { ...base.env, ASF_PASS_KEY: PASS_KEY, COPILOT_GITHUB_TOKEN: COPILOT_TOKEN },
    sandbox: {
      sandboxes,
      passKey: PASS_KEY,
      host: HOST,
      copilotToken: COPILOT_TOKEN,
      model: "auto",
      effort: "medium",
    },
  };
  world.gh.addSubject(44, "ticket");
});
afterEach(async () => {
  await world.dispose();
});

function webhook(event: string, payload: object): Request {
  const body = JSON.stringify({
    repository: { full_name: REPO },
    installation: { id: INSTALLATION_ID },
    ...payload,
  });
  return new Request("https://asf.example/api/github", {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
    },
    body,
  });
}

/** Adds `name` to #44 as `login`, as GitHub does, and waits for the routing and the launch. */
async function label(login = "ruben", name = "agent:smoke"): Promise<string> {
  const subject = world.gh.subject(44);
  if (!subject.labels.includes(name)) subject.labels.push(name);
  const request = webhook("issues", {
    action: "labeled",
    issue: { number: 44 },
    label: { name },
    sender: { login },
  });
  return (await receive(request, config)).routing ?? "";
}

/** The VM's side of the newest run on `sandbox`: what its wrapper and its agent send, through its firewall. */
function vm(sandbox: FakeSandbox) {
  const run = JSON.parse(sandbox.file(`${DIR}/run.json`)) as {
    run: string;
    end: string;
    args: string[];
    env: Record<string, string>;
    minutes: number;
  };
  const mcp = (JSON.parse(sandbox.file(`${DIR}/mcp.json`)) as { mcpServers: { asf: { url: string } } })
    .mcpServers.asf.url;
  const headers = (extra: Record<string, string> = {}) => ({
    "content-type": "application/json",
    ...sandbox.headersFor(HOST),
    ...extra,
  });
  let id = 0;
  return {
    run,
    async rpc(method: string, params: unknown = {}, extra?: Record<string, string>) {
      const response = await receiveTools(
        new Request(mcp, {
          method: "POST",
          headers: headers(extra),
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        }),
        config,
      );
      return {
        status: response.status,
        body:
          response.status === 200
            ? ((await response.json()) as Record<string, unknown>)
            : await response.text(),
      };
    },
    async call(name: string, args: Record<string, unknown> = {}) {
      const { body } = await this.rpc("tools/call", { name, arguments: args });
      const result = (body as { result: { content: { text: string }[]; isError?: boolean } }).result;
      return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError ?? false };
    },
    async end(result: string, body: Record<string, unknown> = {}) {
      const { response, routing } = await receiveEnd(
        new Request(run.end, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ run: run.run, result, exitCode: 0, ...body }),
        }),
        config,
      );
      return { answer: `${String(response.status)} ${await response.text()}`, line: (await routing) ?? "" };
    },
  };
}

test("smoke runs on its subject's sandbox, end to end: tools over HTTP, a reply, and an end that cleans up", async () => {
  const routed = await label();

  assert.equal(routed, `Started smoke on ${REPO}#44.`);
  assert.deepEqual(world.gh.workflowRuns, [], "no Actions run");
  const sandbox = sandboxes.only;
  assert.equal(sandbox.name, "asf-rubenterlingen-portfolio-44");
  assert.equal(sandbox.options.idleMs, 15 * 60_000);
  assert.deepEqual(sandbox.options.setup, [
    `copilot --version 2>/dev/null | grep -qF ${COPILOT_VERSION} || sudo npm install -g --no-audit --no-fund @github/copilot@${COPILOT_VERSION}`,
    `git clone -q --filter=blob:none https://github.com/${REPO}.git /vercel/sandbox/target`,
  ]);
  // The egress: only these hosts, each credential added by the firewall, none in the VM.
  const egress = sandbox.options.egress;
  assert.deepEqual(
    egress.map((e) => e.host),
    [HOST, ...COPILOT_HOSTS, "github.com", "registry.npmjs.org"],
  );
  assert.match(sandbox.headersFor(HOST).authorization ?? "", /^Bearer [\w-]+\.[\w-]+$/);
  for (const host of COPILOT_HOSTS) {
    assert.deepEqual(
      sandbox.headersFor(host, "Bearer something else"),
      {},
      "a request without the dummy keeps its own",
    );
    assert.deepEqual(sandbox.headersFor(host, `Bearer ${COPILOT_DUMMY}`), {
      authorization: `Bearer ${COPILOT_TOKEN}`,
    });
  }
  const basic = sandbox.headersFor("github.com").authorization ?? "";
  const gitToken = Buffer.from(basic.replace(/^Basic /, ""), "base64")
    .toString()
    .replace(/^x-access-token:/, "");
  assert.deepEqual(world.gh.tokenPermissions.get(gitToken), { contents: "read" }, "git only reads");
  // The command: the wrapper, with the subject's session and its prompt.
  const [command] = sandbox.commands;
  assert.equal(command?.script, `exec node ${DIR}/run.mjs`);
  const agent = vm(sandbox);
  assert.match(agent.run.run, /^\d{13}-1$/);
  assert.equal(agent.run.end, `https://${HOST}/api/asf/end`);
  assert.equal(agent.run.minutes, 12);
  assert.deepEqual(agent.run.env, { COPILOT_GITHUB_TOKEN: COPILOT_DUMMY, COPILOT_AUTO_UPDATE: "false" });
  const session = agent.run.args[agent.run.args.indexOf("--session-id") + 1] ?? "";
  assert.match(session, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(
    agent.run.args.join(" "),
    /--additional-mcp-config @\/vercel\/sandbox\/\.asf\/mcp\.json --disable-builtin-mcps/,
  );
  assert.match(sandbox.file(`${DIR}/prompt.md`), /Call `find_tickets` with `label` set to `agent:smoke`/);
  const owner = agent.run.run.replace(/-1$/, "");
  assert.deepEqual(world.gh.working(44), [`${owner} Thinking…`], "the run claimed its working comment");
  assert.ok(world.gh.subject(44).labels.includes("agent:working"));

  // The agent, through the asf function.
  const hello = await agent.rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "copilot", version: "1" },
  });
  assert.equal((hello.body as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "asf");
  const listed = await agent.rpc("tools/list");
  assert.deepEqual(
    (listed.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
    ["find_tickets", "reply"],
  );
  const found = await agent.call("find_tickets", { label: "agent:smoke" });
  assert.deepEqual(
    (JSON.parse(found.text) as { key: string }[]).map((t) => t.key),
    ["44"],
  );
  const refused = await agent.call("set_labels", { add: ["bug"], remove: [] });
  assert.match(refused.text, /set_labels isn't one of smoke's tools/);
  const replied = await agent.call("reply", { text: "I finished the smoke test." });
  assert.equal(replied.isError, false, replied.text);
  assert.deepEqual(world.gh.replies(44), ["I finished the smoke test."]);
  assert.match(
    world.gh.subject(44).comments.at(-1)?.body ?? "",
    new RegExp(`<!-- asf-reply ${agent.run.run} \\S+ task=smoke -->$`),
  );

  // The wrapper's end.
  const ended = await agent.end("success", { output: "Found 1 ticket." });
  assert.equal(ended.answer, `202 Accepted: the end of ${agent.run.run}.`);
  assert.equal(ended.line, `Ended ${agent.run.run} on ${REPO}#44: success.`);
  assert.deepEqual(world.gh.working(44), [], "the working comment is gone");
  assert.equal(world.gh.subject(44).labels.includes("agent:working"), false);
  assert.deepEqual(
    world.gh.replies(44),
    ["I finished the smoke test."],
    "the agent's reply is the run's only one",
  );
  const log = (await readRunLog(config.redis, agent.run.run)).map((line) => line.replace(/^\S+ /, ""));
  assert.deepEqual(
    log.map((line) => line.replace(/\d+ ?ms/g, "N ms").replace(/[\d.]+ s/g, "N s")),
    [
      `smoke on ${REPO}#44, try 1: routed`,
      "sandbox created in N ms",
      "agent started in N ms",
      'asf find_tickets ok N ms {"label":"agent:smoke"}',
      'asf set_labels refused: set_labels isn\'t one of smoke\'s tools. N ms {"add":["bug"],"remove":[]}',
      'asf reply ok N ms {"text":"I finished the smoke test."}',
      "agent output:\nFound 1 ticket.",
      "agent ended: success (exit 0)",
      "end ok",
      "timings from the route:, sandbox N s, agent N s, first tool call N s, reply N s, end N s",
    ],
  );
});

test("the next input on a subject finds its sandbox running: it gets the run's new egress, and 15 more minutes", async () => {
  await label();
  const first = vm(sandboxes.only);
  await first.call("reply", { text: "I finished the smoke test." });
  await first.end("success");

  await label();

  const sandbox = sandboxes.only;
  assert.deepEqual(sandbox.found, ["created", "running"]);
  assert.deepEqual(sandbox.extended, [IDLE_MS]);
  assert.equal(sandbox.commands.length, 2);
  const second = vm(sandbox);
  assert.notEqual(second.run.run, first.run.run);
  assert.equal(
    second.run.args[second.run.args.indexOf("--session-id") + 1],
    first.run.args[first.run.args.indexOf("--session-id") + 1],
    "the same session",
  );
  // The first run's pass is no longer the sandbox's, and a write with it finds its run over.
  const stale = await first.end("success");
  assert.match(stale.answer, /^409 Ignored: the pass is \d+-1's, not \d+-1's\.$/);
});

test("the asf function and the run's end refuse a call without a valid pass of a run at work, and say why", async () => {
  await label();
  const agent = vm(sandboxes.only);
  const claims = {
    target: REPO,
    subject: "44",
    task: "smoke",
    run: agent.run.run,
    tools: ["find_tickets", "reply"],
    expires: Date.now() + PASS_MS,
  };
  const bearer = (key: string, pass: Pass) => ({ authorization: `Bearer ${signPass(key, pass)}` });
  /** What the asf function's tools and the run's end answer a call with these headers. */
  const both = async (headers: Record<string, string>) => {
    const tools = await receiveTools(
      new Request(`https://${HOST}/api/asf/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      config,
    );
    const ended = await receiveEnd(
      new Request(`https://${HOST}/api/asf/end`, {
        method: "POST",
        headers,
        body: JSON.stringify({ run: agent.run.run, result: "success" }),
      }),
      config,
    );
    return [
      `${String(tools.status)} ${await tools.text()}`,
      `${String(ended.response.status)} ${await ended.response.text()}`,
    ];
  };
  const refusals = {
    none: await both({}),
    forged: await both(bearer("another-key", claims)),
    expired: await both(bearer(PASS_KEY, { ...claims, expires: Date.now() - 1 })),
    unknown: await both(bearer(PASS_KEY, { ...claims, run: "1234567890123-1" })),
    otherTask: await both(bearer(PASS_KEY, { ...claims, task: "implement" })),
  };

  const run = agent.run.run;
  assert.deepEqual(refusals, {
    none: Array(2).fill("401 Refused: the request carries no pass."),
    forged: Array(2).fill("401 Refused: the pass's signature doesn't match."),
    expired: Array(2).fill("401 Refused: the pass has expired."),
    unknown: Array(2).fill("401 Refused: the pass's run 1234567890123-1 is unknown."),
    otherTask: Array(2).fill(`401 Refused: the pass's run ${run} is unknown.`),
  });
  for (const answers of Object.values(refusals)) {
    for (const answer of answers) assert.doesNotMatch(answer, new RegExp(`${PASS_KEY}|${COPILOT_TOKEN}`));
  }
  const fewer = await agent.rpc("tools/list", {}, bearer(PASS_KEY, { ...claims, tools: ["find_tickets"] }));
  assert.deepEqual(
    (fewer.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
    ["find_tickets"],
    "a pass's tools narrow its task's",
  );

  // Its end revokes the pass at once: the agent's next call, and a second end, are refused.
  const own = sandboxes.only.headersFor(HOST);
  await agent.call("reply", { text: "I finished the smoke test." });
  await agent.end("success");
  const after = await both(own);
  assert.deepEqual(after, Array(2).fill(`401 Refused: run ${run} has ended.`));
});

test("a run that fails before its reply tries again on the same sandbox, and the last try replies", async () => {
  await label();

  for (let tries = 1; tries <= 3; tries++) {
    const agent = vm(sandboxes.only);
    assert.equal(sandboxes.only.commands.length, tries);
    await agent.end("failed");
  }

  assert.deepEqual(world.gh.replies(44), [
    "I couldn't finish the smoke test after 3 tries. Reply to try again.",
  ]);
  assert.deepEqual(world.gh.working(44), []);
  assert.equal(world.gh.subject(44).labels.includes("agent:working"), false);
});

test("a launch that fails ends its run as failed, and the tries end with a reply", async () => {
  sandboxes.failing = true;

  await label();

  assert.deepEqual(world.gh.replies(44), [
    "I couldn't finish the smoke test after 3 tries. Reply to try again.",
  ]);
  assert.deepEqual(world.gh.working(44), []);
  assert.equal(world.gh.subject(44).labels.includes("agent:working"), false);
});

test("input while smoke works on the sandbox waits for it, and its end sends the input on", async () => {
  world.gh.subject(44).labels.push("agent");
  await label();
  const comment = world.gh.comment(44, "ruben", "Anything else?");

  const waited = await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 44 },
      comment: { id: comment.id },
      sender: { login: "ruben" },
    }),
    config,
  );
  assert.equal(
    await waited.routing,
    `Waiting: smoke is running on ${REPO}#44, so the input waits for it (agent:input-pending).`,
  );

  const agent = vm(sandboxes.only);
  await agent.call("reply", { text: "I finished the smoke test." });
  await agent.end("success");

  assert.deepEqual(
    world.gh.workflowRuns.map((run) => run.workflow),
    ["comment-response.yml"],
    "a comment response, on Actions",
  );
  assert.equal(world.gh.subject(44).labels.includes("agent:input-pending"), false);
});

test("smoke runs the App starts, as the daily canary's, never trip the chain guard nor count for it, nor wait for a human", async () => {
  world.gh.subject(44).labels.push("needs-human");
  for (let i = 0; i < 4; i++) {
    assert.equal(await label(BOT_LOGIN), `Started smoke on ${REPO}#44.`);
    const agent = vm(sandboxes.only);
    await agent.call("reply", { text: "I finished the smoke test." });
    await agent.end("success");
  }
  world.gh.subject(44).labels = world.gh.subject(44).labels.filter((l) => l !== "needs-human");

  const implement = await label(BOT_LOGIN, "agent:implement");

  assert.equal(world.gh.subject(44).comments.filter((c) => c.body.startsWith("I've paused")).length, 0);
  assert.equal(implement, `Started implement on ${REPO}#44.`, "the smoke runs don't count for other tasks");
});

test("a smoke on the sandbox route starts only when its group has no run at work: there is no queue", async () => {
  await label();

  const second = await label();

  assert.equal(second, `Ignored: smoke is at work on ${REPO}#44, and smoke waits in no queue.`);
  assert.equal(sandboxes.only.commands.length, 1);
});

test("the sandbox's Copilot CLI is the one the runner's agent pins", () => {
  const pinned = JSON.parse(
    readFileSync(join(import.meta.dirname, "../runner/agents/copilot/package.json"), "utf8"),
  ) as {
    dependencies: Record<string, string>;
  };
  assert.equal(COPILOT_VERSION, pinned.dependencies["@github/copilot"]);
});
