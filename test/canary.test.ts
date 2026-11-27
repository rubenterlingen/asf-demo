// The canary end to end: runner/bin/canary.ts as a process against the fake GitHub, with the test
// playing the rest of the factory on asf-demo#44 as the label's webhook would set it going.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { replyTag, workingBody } from "../lib/reply.ts";
import { runLogKey } from "../lib/tools/store.ts";
import { APP_KEYS, ASF_REPO, BOT_LOGIN, CLIENT_ID, FakeGitHub, type Comment } from "./support/fake-github.ts";
import { FakeRedis, REDIS_TOKEN } from "./support/fake-redis.ts";
import { runBin, type BinResult } from "./support/bin.ts";

const TICKET = 44;
const SMOKE = "agent:smoke";

let gh: FakeGitHub;
let redis: FakeRedis;
let dir: string;
beforeEach(async () => {
  redis = await new FakeRedis().start();
  // asf-demo is the target repo here: the canary's ticket is asf-demo's own.
  gh = new FakeGitHub(ASF_REPO);
  // A second per timestamp, so the canary's few calls a poll keep within its windows.
  gh.tickMs = 1000;
  await gh.start();
  gh.addSubject(TICKET, "ticket");
  dir = mkdtempSync(join(tmpdir(), "asf-canary-"));
});
afterEach(async () => {
  await gh.stop();
  await redis.stop();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * When each part of the smoke run happens, in seconds after the label by GitHub's clock; a part
 * left out never happens. `start` logs the agent's start, `cleanup` deletes the working comment,
 * `done` logs the end's `end` line.
 */
type Factory = {
  working?: number;
  start?: number;
  reply?: number;
  cleanup?: number;
  done?: number;
  end?: string;
  /** When a reply from an older smoke run on #44 lands, as one that ran late. */
  stale?: number;
};

const WORKS: Factory = { working: 3, start: 20, reply: 60, cleanup: 65, done: 70 };

/** The run on the sandbox route the label starts, named by the router's clock as it starts it. */
let runId = 0;
/** An older smoke run on #44, from an hour before the label. */
let oldRun = 0;

/** Plays the receiver and the smoke run on #44, from the newest time `agent:smoke` was added. */
function factory(steps: Factory): void {
  const done = new Set<keyof Factory>();
  let working: Comment | undefined;
  gh.onRequest = () => {
    const label = gh
      .subject(TICKET)
      .labelHistory.findLast((change) => change.action === "labeled" && change.label === SMOKE);
    if (!label) return;
    runId = Date.parse(label.createdAt) + 500;
    oldRun = Date.parse(label.createdAt) - 3600_000;
    const at = (seconds: number) => new Date(Date.parse(label.createdAt) + seconds * 1000).toISOString();
    const due = (part: keyof Factory) => {
      const seconds = steps[part];
      if (typeof seconds !== "number" || done.has(part)) return undefined;
      if (gh.time < Date.parse(label.createdAt) + seconds * 1000) return undefined;
      done.add(part);
      return at(seconds);
    };
    const post = (body: string, createdAt: string) => {
      const comment = gh.comment(TICKET, BOT_LOGIN, body);
      comment.createdAt = comment.updatedAt = createdAt;
      return comment;
    };
    const log = (line: string) => {
      const key = runLogKey(`${String(runId)}-1`);
      const lines = [...redis.list(key), line];
      redis.keys.set(key, { value: JSON.stringify(lines), expiresAt: Infinity });
    };
    const reply = (run: number, when: string) =>
      post(
        `I finished the smoke test.\n\n${replyTag({ run: `${String(run)}-1`, startedAt: when, mark: null, task: "smoke", tries: 1 })}`,
        when,
      );
    let when: string | undefined;
    if ((when = due("stale"))) reply(oldRun, when);
    if ((when = due("working")))
      working = post(workingBody("Thinking…", String(runId), { task: "smoke" }), when);
    if ((when = due("start"))) log(`${when} agent started in 900 ms`);
    if ((when = due("reply"))) {
      reply(runId, when);
      log(`${when} asf reply ok 300ms {"text":"I finished the smoke test."}`);
    }
    if (due("cleanup")) {
      const subject = gh.subject(TICKET);
      subject.comments = subject.comments.filter((c) => c !== working);
    }
    if ((when = due("done"))) log(`${when} ${steps.end ?? "end ok"}`);
  };
}

/** Starts runner/bin/canary.ts as the workflow does; `onSpawn` gets the process. */
function canary(onSpawn?: (child: ChildProcess) => void): Promise<BinResult> {
  return runBin(
    "canary.ts",
    {
      GITHUB_API_URL: gh.url,
      GITHUB_REPOSITORY: ASF_REPO,
      ASF_APP_CLIENT_ID: CLIENT_ID,
      ASF_APP_PRIVATE_KEY: APP_KEYS.privateKey,
      KV_REST_API_URL: redis.url,
      KV_REST_API_TOKEN: REDIS_TOKEN,
      ASF_CANARY_POLL_MS: "1",
    },
    join(dir, "summary.md"),
    onSpawn,
  );
}

/** The App took `agent:smoke` off #44 again, after it added it, and left none of the run's comments. */
function assertTidy(): void {
  assert.deepEqual(
    gh
      .subject(TICKET)
      .comments.filter((c) => c.author === BOT_LOGIN && !c.body.includes(`asf-reply ${String(oldRun)}-`)),
    [],
    "#44 is empty again",
  );
  assert.equal(gh.subject(TICKET).labels.includes(SMOKE), false, "agent:smoke is off #44");
  const smoke = gh.labelEvents.filter((event) => event.number === TICKET && event.label === SMOKE);
  assert.deepEqual(
    smoke.slice(-2).map((event) => `${event.action} ${event.actor}`),
    [`labeled ${BOT_LOGIN}`, `unlabeled ${BOT_LOGIN}`],
  );
}

/** The summary's row for a check, as `<check> | <result>`. */
const row = (summary: string, check: string) =>
  summary
    .split("\n")
    .find((line) => line.startsWith(`| ${check} |`))
    ?.split(/(?<!\\)\|/)
    .slice(2, -1)
    .map((cell) => cell.trim())
    .join(" | ");

test("a canary whose smoke run works end to end passes, and its summary has the timings by GitHub's clock", async () => {
  factory(WORKS);

  const { code, output, summary } = await canary();

  assert.equal(code, 0, output);
  assertTidy();
  assert.equal(row(summary, "the working comment"), "3 s");
  assert.equal(row(summary, "the agent's start"), "20 s");
  assert.equal(row(summary, "the reply"), "60 s");
  assert.equal(row(summary, "Working comment within 10 s of the label"), "pass");
  assert.equal(row(summary, "Reply within 3 minutes of the label"), "pass");
  assert.equal(row(summary, "No working comment left after the reply"), "pass");
  assert.equal(row(summary, "The smoke run's end logged no error"), "pass");
  assert.deepEqual(
    [...gh.tokenPermissions.values()],
    [{ issues: "write" }],
    "the App's token only labels and reads",
  );
});

test("a working comment later than 10 s after the label fails the canary", async () => {
  factory({ ...WORKS, working: 15 });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(row(summary, "the working comment"), "15 s");
  assert.match(row(summary, "Working comment within 10 s of the label") ?? "", /^fail/);
  assert.equal(row(summary, "Reply within 3 minutes of the label"), "pass");
});

test("no reply within 3 minutes fails the canary", async () => {
  factory({ working: 3, start: 20 });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(row(summary, "the reply"), "none");
  assert.equal(row(summary, "the agent's start"), "20 s");
  assert.match(row(summary, "Reply within 3 minutes of the label") ?? "", /^fail/);
});

test("a working comment still on #44 after the reply's grace fails the canary", async () => {
  factory({ ...WORKS, cleanup: undefined });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.match(row(summary, "No working comment left after the reply") ?? "", /^fail/);
  assert.equal(row(summary, "The smoke run's end logged no error"), "pass");
});

test("an error in the smoke run's end fails the canary, and the summary names it", async () => {
  const error =
    "end failed: Releasing asf-route-rubenterlingen/asf-demo-44 failed: RedisError: Redis EVAL: 503 `a | b`";
  factory({ ...WORKS, end: error });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(
    row(summary, "The smoke run's end logged no error"),
    "fail: end failed: Releasing asf-route-rubenterlingen/asf-demo-44 failed: RedisError: Redis EVAL: 503 \\`a \\| b\\`",
    "the line, with what Markdown would read as table or code escaped",
  );
});

test("agent:smoke left on #44 by a cancelled canary comes off first, so adding it sends a webhook", async () => {
  gh.subject(TICKET).labels.push(SMOKE);
  factory(WORKS);

  const { code, output } = await canary();

  assert.equal(code, 0, output);
  assertTidy();
  assert.deepEqual(
    gh.labelEvents.map((event) => event.action),
    ["unlabeled", "labeled", "unlabeled"],
  );
});

test("a cancelled canary still takes agent:smoke off #44", async () => {
  factory({});

  const { code } = await canary((child) => {
    const timer = setInterval(() => {
      if (gh.subject(TICKET).labels.includes(SMOKE)) {
        clearInterval(timer);
        child.kill("SIGINT");
      }
    }, 5);
  });

  assert.equal(code, 1);
  assertTidy();
});

test("a working comment that never comes fails the canary", async () => {
  factory({ ...WORKS, working: undefined });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(row(summary, "the working comment"), "none");
  assert.equal(row(summary, "Working comment within 10 s of the label"), "fail: none came");
});

test("an older smoke run's reply in the window isn't this canary's: only the reply of the run the label started counts", async () => {
  factory({ ...WORKS, stale: 10 });

  const { code, output, summary } = await canary();

  assert.equal(code, 0, output);
  assertTidy();
  assert.equal(row(summary, "the reply"), "60 s");
  assert.equal(gh.replies(TICKET).length, 1, "the older run's reply stays: it isn't this canary's");
});

test("a smoke run whose end never logs fails the end's check", async () => {
  factory({ ...WORKS, done: undefined });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(
    row(summary, "The smoke run's end logged no error"),
    `fail: run ${String(runId)}'s end didn't log within 3 minutes of the reply`,
  );
});

test("Redis down fails the canary: the smoke run's log can't be read", async () => {
  factory(WORKS);
  redis.down = true;

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.match(
    row(summary, "The smoke run's end logged no error") ?? "",
    new RegExp(
      `^fail: run ${String(runId)}'s log can't be read: Error: Redis LRANGE: 503 Service Unavailable$`,
    ),
  );
});
