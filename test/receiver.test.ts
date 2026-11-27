// The webhook receiver: receive() on signed webhooks, in process, against the fake GitHub and the
// fake Redis. It answers at once and routes after: each test awaits the routing it returns.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { lockKey } from "../lib/router.ts";
import { configFromEnv, receive, type ReceiverConfig } from "../lib/receiver.ts";
import { parseRepo } from "../lib/subject.ts";
import { FACTORY_REPO, BOT_LOGIN, CLIENT_ID, INSTALLATION_ID } from "./support/fake-github.ts";
import { REPO, World } from "./support/world.ts";

const SECRET = "webhook-secret";

let world: World;
let config: ReceiverConfig;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
  config = world.receiverConfig(SECRET);
});
afterEach(async () => {
  await world.dispose();
});

/** A delivery as GitHub sends it, signed with `secret`; `null` sends no signature. */
function webhook(event: string, payload: object, secret: string | null = SECRET): Request {
  const body = JSON.stringify({
    repository: { full_name: REPO },
    installation: { id: INSTALLATION_ID },
    ...payload,
  });
  const headers: Record<string, string> = { "x-github-event": event, "content-type": "application/json" };
  if (secret !== null) {
    headers["x-hub-signature-256"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  }
  return new Request("https://factory.example/api/github", { method: "POST", headers, body });
}

const sender = (login: string) => ({ sender: { login } });

/** Delivers a webhook and waits for its routing: the answer, and the line the routing logged. */
async function deliver(request: Request, receiverConfig = config): Promise<{ answer: string; line: string }> {
  const { response, routing } = await receive(request, receiverConfig);
  return { answer: `${String(response.status)} ${await response.text()}`, line: (await routing) ?? "" };
}

const commented = (number: number, id: number, login = "ruben") =>
  webhook("issue_comment", { action: "created", issue: { number }, comment: { id }, ...sender(login) });

const labeled = (number: number, label: string, login = "ruben") =>
  webhook("issues", { action: "labeled", issue: { number }, label: { name: label }, ...sender(login) });

/** The runs started, as `<workflow> <inputs as JSON>`. */
const starts = () => world.gh.workflowRuns.map((run) => `${run.workflow} ${JSON.stringify(run.inputs)}`);

test("a human's comment starts a comment response, with its working comment posted and handed to the run", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Help me plan this.");

  const { answer, line } = await deliver(commented(7, comment.id));

  assert.equal(answer, `202 Accepted: issue_comment created on ${REPO}#7.`);
  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  const working = world.gh.subject(7).comments.at(-1);
  assert.ok(working);
  assert.deepEqual(run.inputs, {
    repo: REPO,
    number: "7",
    try: "1",
    "working-comment": String(working.id),
  });
  assert.equal(run.ref, "main");
  assert.deepEqual(world.gh.working(7), [`${String(run.id)} Thinking…`]);
  assert.deepEqual(
    world.gh.writes,
    [`comment ${String(working.id)}`, "start comment-response.yml", `edit ${String(working.id)}`],
    "the comment, then the run, then the comment names its run",
  );
});

test("each task's run gets its own words in the working comment", async () => {
  const cases = [
    [10, "agent:implement", "Building…"],
    [11, "agent:plan", "Thinking…"],
    [12, "agent", "Thinking…"],
  ] as const;
  for (const [number, label] of cases) world.gh.addSubject(number, "ticket").labels.push(label);
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7").labels.push("agent:review");

  for (const [number, label] of cases) await deliver(labeled(number, label));
  await deliver(
    webhook("pull_request", {
      action: "labeled",
      pull_request: { number: 8 },
      label: { name: "agent:review" },
      ...sender("ruben"),
    }),
  );

  assert.deepEqual(
    [10, 11, 12, 8].map((n) => world.gh.working(n).map((w) => w.replace(/^\S+ /, ""))),
    [["Building…"], ["Thinking…"], ["Thinking…"], ["Reviewing…"]],
  );
});

test("two events for one subject a second apart are routed one after the other, under its lock", async () => {
  const ticket = world.gh.addSubject(7, "ticket");
  ticket.labels.push("agent:implement");
  const comment = world.gh.comment(7, "ruben", "Start with the header.");
  const key = lockKey({ repo: parseRepo(REPO), key: "7" });
  const tries = () => world.redis.commands.filter((c) => c.startsWith(`SET ${key} `)).length;
  // The label's route holds the lock for a second after its read; the comment arrives meanwhile.
  let second: Promise<{ answer: string; line: string }> | undefined;
  world.gh.afterNextRead(async () => {
    second = deliver(commented(7, comment.id));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.ok(tries() >= 2, "the comment's route tried for the lock while the label's held it");
  });

  const first = await deliver(labeled(7, "agent:implement"));
  const { line } = await (second ?? Promise.reject(new Error("no second event")));

  assert.equal(first.line, `Started implement on ${REPO}#7.`);
  assert.equal(
    line,
    `Waiting: implement is running on ${REPO}#7, so the input waits for it (agent:input-pending).`,
  );
  assert.deepEqual(
    starts().map((s) => s.split(" ")[0]),
    ["implement.yml"],
  );
  assert.equal(world.redis.get(key), null, "both released it");
});

/** Resolves once `check` holds, looking every 10 ms. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
}

test("an event that finds its subject locked for the whole wait is logged and dropped", async (t) => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Hello.");
  const key = lockKey({ repo: parseRepo(REPO), key: "7" });
  world.redis.keys.set(key, { value: "someone else", expiresAt: Infinity });
  // The clock jumps the minute the receiver waits; its tries go on at their own pace.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  const delivery = deliver(commented(7, comment.id));
  await until(() => world.redis.commands.filter((c) => c.startsWith(`SET ${key} `)).length >= 2);
  t.mock.timers.tick(60_000);
  const { line } = await delivery;

  assert.equal(line, `Dropped: issue_comment created on ${REPO}#7, as ${key} stayed locked for 60 s.`);
  assert.deepEqual(starts(), []);
  assert.deepEqual(world.gh.working(7), []);
  assert.equal(world.redis.get(key), "someone else", "the lock stays its holder's");
});

test("the routing logs a line as it begins, and one with what it did and its timings; the answer waits for neither", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const { response, routing } = await receive(commented(7, comment.id), config);
    assert.equal(response.status, 202);
    assert.deepEqual(starts(), [], "nothing started before the answer");
    await routing;
  } finally {
    console.log = log;
  }

  assert.equal(logged.length, 2);
  assert.equal(logged[0], `Routing issue_comment created on ${REPO}#7…`);
  assert.match(logged[1] ?? "", /^Started comment-response on .*#7\. /);
  for (const step of ["connect", "connect-factory", "route", "revoke", "total"]) {
    assert.match(logged[1] ?? "", new RegExp(`(^|, | )${step};dur=\\d+`), step);
  }
});

test("on a PR, a comment and a review are the PR's input", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const comment = world.gh.comment(8, "ruben", "Why this name?");
  const review = world.gh.review(8, "ruben", "Rename it.");

  const lines = [];
  for (const delivery of [
    webhook("issue_comment", {
      action: "created",
      issue: { number: 8, pull_request: {} },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    webhook("pull_request_review", {
      action: "submitted",
      pull_request: { number: 8 },
      review: { id: review.id },
      ...sender("ruben"),
    }),
  ]) {
    lines.push((await deliver(delivery)).line);
  }

  assert.deepEqual(lines, [
    `Started comment-response on ${REPO}#8.`,
    `Started comment-response on ${REPO}#8, in place of its run in progress.`,
  ]);
  assert.equal(world.gh.working(8).length, 1, "the second run took over the first one's working comment");
});

test("the receiver asks for the App's slug once, and takes the target's installation from the delivery", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comments = [world.gh.comment(7, "ruben", "One."), world.gh.comment(7, "ruben", "Two.")];

  for (const comment of comments) await deliver(commented(7, comment.id));

  const calls = (call: string) => world.gh.appCalls.filter((c) => c === call).length;
  assert.equal(calls("GET /app"), 1);
  assert.equal(calls(`GET /repos/${REPO}/installation`), 0);
  assert.equal(world.gh.workflowRuns.length, 2);
});

test("the receiver revokes every token it made once it has routed, also for what it ignores", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(8, "ticket");
  const comment = world.gh.comment(7, "ruben", "Plan this.");

  await deliver(commented(7, comment.id));
  await deliver(webhook("issues", { action: "edited", issue: { number: 8 }, ...sender("ruben") }));

  assert.equal(world.gh.workflowRuns.length, 1, "the start had a live token");
  assert.notEqual(world.gh.tokens.size, 0);
  assert.equal([...world.gh.tokens.values()].includes(true), false);
});

test("a run that can't be started leaves no working comment, and the failure is logged", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.gh.failStart = () => true;

  const { answer, line } = await deliver(commented(7, comment.id));

  assert.match(answer, /^202 /);
  assert.match(line, /^Failed: issue_comment created on .*#7: .*500/);
  assert.deepEqual(world.gh.working(7), []);
});

test("a delivery without the right signature is refused and does nothing", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const payload = { action: "created", issue: { number: 7 }, comment: { id: 1 }, ...sender("ruben") };

  const wrong = await receive(webhook("issue_comment", payload, "not-the-secret"), config);
  const unsigned = await receive(webhook("issue_comment", payload, null), config);

  assert.deepEqual([wrong.response.status, unsigned.response.status], [401, 401]);
  assert.equal(wrong.routing ?? unsigned.routing, undefined);
  assert.deepEqual(world.gh.writes, []);
});

test("what the router ignores gets nothing: no run, no working comment", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(8, "ticket");
  world.branch("agent/9");
  const fork = world.gh.addSubject(9, "pr", "agent/9");
  fork.fromFork = true;
  const note = world.gh.comment(7, BOT_LOGIN, "🤖 The factory finished replying.");

  const results = await Promise.all([
    deliver(webhook("ping", { zen: "Keep it logically awesome." })),
    deliver(
      webhook("issue_comment", {
        action: "edited",
        issue: { number: 7 },
        comment: { id: note.id },
        ...sender(BOT_LOGIN),
      }),
    ),
    deliver(webhook("issues", { action: "edited", issue: { number: 8 }, ...sender("ruben") })),
    deliver(webhook("pull_request", { action: "edited", pull_request: { number: 9 }, ...sender("ruben") })),
  ]);

  assert.deepEqual(
    results.map((r) => r.line || r.answer),
    [
      "200 Ignored: ping isn't about a ticket or PR.",
      `Ignored: the App's own issue_comment on ${REPO}#7.`,
      `Ignored: ${REPO}#8 isn't a factory ticket or PR.`,
      `Ignored: ${REPO}#9 is a PR from a fork.`,
    ],
  );
  assert.deepEqual(world.gh.writes, []);
});

test("the receiver's config comes from Vercel's environment, and names what's missing", () => {
  const env = {
    GITHUB_WEBHOOK_SECRET: SECRET,
    FACTORY_APP_CLIENT_ID: CLIENT_ID,
    FACTORY_APP_PRIVATE_KEY: "key",
    FACTORY_REPO: FACTORY_REPO,
    KV_REST_API_URL: "https://redis.example",
    KV_REST_API_TOKEN: "token",
  };

  assert.deepEqual(configFromEnv(env), {
    secret: SECRET,
    clientId: CLIENT_ID,
    privateKey: "key",
    factoryRepo: FACTORY_REPO,
    ref: "main",
    apiUrl: "https://api.github.com",
    redis: { url: "https://redis.example", token: "token" },
    env,
  });
  assert.equal(configFromEnv({ ...env, FACTORY_REF: "speed" }).ref, "speed");
  assert.equal(configFromEnv({ ...env, JIRA_WEBHOOK_SECRET: "jira" }).jiraSecret, "jira");
  assert.throws(() => configFromEnv({ ...env, FACTORY_REPO: "" }), /FACTORY_REPO is not set/);
  assert.throws(() => configFromEnv({ ...env, KV_REST_API_TOKEN: "" }), /KV_REST_API_TOKEN is not set/);
});

test("the receiver reads each setting by its FACTORY_ name, and by its old ASF_ name when that's unset", () => {
  const base = {
    GITHUB_WEBHOOK_SECRET: SECRET,
    KV_REST_API_URL: "https://redis.example",
    KV_REST_API_TOKEN: "token",
  };
  const renamed = {
    ...base,
    FACTORY_APP_CLIENT_ID: "new-id",
    FACTORY_APP_PRIVATE_KEY: "new-key",
    FACTORY_REPO: "rubenterlingen/factory",
    FACTORY_REF: "next",
  };
  const old = {
    ...base,
    ASF_APP_CLIENT_ID: "old-id",
    ASF_APP_PRIVATE_KEY: "old-key",
    ASF_REPO: "rubenterlingen/asf-demo",
    ASF_REF: "speed",
  };
  const pick = ({ clientId, privateKey, factoryRepo, ref }: ReceiverConfig) => ({
    clientId,
    privateKey,
    factoryRepo,
    ref,
  });

  assert.deepEqual(pick(configFromEnv(renamed)), {
    clientId: "new-id",
    privateKey: "new-key",
    factoryRepo: "rubenterlingen/factory",
    ref: "next",
  });
  assert.deepEqual(pick(configFromEnv(old)), {
    clientId: "old-id",
    privateKey: "old-key",
    factoryRepo: "rubenterlingen/asf-demo",
    ref: "speed",
  });
  assert.deepEqual(
    pick(configFromEnv({ ...old, ...renamed })),
    pick(configFromEnv(renamed)),
    "the new name wins",
  );
  assert.deepEqual(
    pick(configFromEnv({ ...old, FACTORY_REPO: "" })).factoryRepo,
    "rubenterlingen/asf-demo",
    "an empty one is unset",
  );
  assert.throws(() => configFromEnv(base), /FACTORY_APP_CLIENT_ID is not set/);
});

test("a push to a factory PR with agent:review starts a review, a human's or the App's", async () => {
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent", "agent:review");

  const lines = [];
  for (const login of ["ruben", BOT_LOGIN]) {
    lines.push(
      (
        await deliver(
          webhook("pull_request", { action: "synchronize", pull_request: { number: 8 }, ...sender(login) }),
        )
      ).line,
    );
  }

  assert.deepEqual(lines, [
    `Started review on ${REPO}#8.`,
    `Started review on ${REPO}#8, in place of its run in progress.`,
  ]);
});

test("when GitHub starts a run without saying its ID, the run is found by its working comment", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.gh.startsWithoutRunId = true;
  world.gh.unlistedRuns = 1;

  const { line } = await deliver(commented(7, comment.id));

  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  const [run] = world.gh.workflowRuns;
  assert.ok(run);
  assert.match(run.title, new RegExp(` · comment ${run.inputs["working-comment"] ?? ""}$`));
  assert.deepEqual(world.gh.working(7), [`${String(run.id)} Thinking…`], "claimed once GitHub listed it");
});

test("with Redis down, the event is routed without the lock, and the log says why", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.redis.down = true;
  const errors: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    const { line } = await deliver(commented(7, comment.id));
    assert.equal(line, `Started comment-response on ${REPO}#7.`);
  } finally {
    console.error = error;
  }

  assert.deepEqual(errors, [`${REPO}#7 goes on without its lock: Redis SET: 503 Service Unavailable`]);
});

test("a short Redis outage is retried, so the event is routed under its lock", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.redis.failNext = 2;

  const { line } = await deliver(commented(7, comment.id));

  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  assert.equal(world.redis.failNext, 0);
  assert.ok(
    world.redis.commands.some((c) => c.startsWith(`SET `)),
    "the lock was taken after the retries",
  );
});

test("a route that fails is tried once more", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  let failures = 1;
  world.gh.failStart = () => failures-- > 0;

  const { line } = await deliver(commented(7, comment.id));

  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  assert.equal(world.gh.working(7).length, 1, "the failed try left no working comment");
});

test("a route that holds the lock renews it every 10 s, and stops once it lets go", async (t) => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  const key = lockKey({ repo: parseRepo(REPO), key: "7" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const renewals = () => world.redis.commands.filter((c) => c.includes("pexpire")).length;
  // The route is slow: its read of the subject waits for two renewals.
  world.gh.afterNextRead(async () => {
    t.mock.timers.tick(10_000);
    await until(() => renewals() === 1);
    t.mock.timers.tick(10_000);
    await until(() => renewals() === 2);
  });

  const { line } = await deliver(commented(7, comment.id));
  t.mock.timers.tick(30_000);

  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  assert.equal(renewals(), 3, "two as it went, and one to confirm the lock before the run started");
  assert.equal(world.redis.get(key), null);
});

test("a route that lost its lock before the run's start stops there, and starts nothing", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  const key = lockKey({ repo: parseRepo(REPO), key: "7" });
  // The lock expires during the route, and another event's route takes it.
  world.gh.afterNextRead(() => {
    world.redis.keys.set(key, { value: "another route", expiresAt: Infinity });
  });

  const { line } = await deliver(commented(7, comment.id));

  assert.equal(line, `Stopped: the lock on ${REPO}#7 expired before comment-response started.`);
  assert.deepEqual(starts(), []);
  assert.deepEqual(world.gh.working(7), []);
  assert.equal(world.redis.get(key), "another route", "and the other route's lock stays");
});

test("a run that started but can't be found starts once, with its working comment unclaimed", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.gh.startsWithoutRunId = true;
  world.gh.failRunListings = true;

  const { line } = await deliver(commented(7, comment.id));

  assert.equal(line, `Started comment-response on ${REPO}#7.`);
  assert.equal(world.gh.workflowRuns.length, 1, "no second start");
  assert.deepEqual(world.gh.working(7), ["(unclaimed) Thinking…"]);
});
