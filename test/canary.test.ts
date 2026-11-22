// The canary end to end: runner/bin/canary.ts as a process against the fake GitHub, with the test
// playing the rest of the factory on asf-demo#44 as the label's webhook would set it going.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { replyTag, workingBody } from "../lib/reply.ts";
import {
  ACTIONS_TOKEN,
  APP_KEYS,
  ASF_REPO,
  BOT_LOGIN,
  CLIENT_ID,
  FakeGitHub,
  type Comment,
  type WorkflowRun,
} from "./support/fake-github.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TICKET = 44;
const SMOKE = "agent:smoke";

let gh: FakeGitHub;
let dir: string;
beforeEach(async () => {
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
  rmSync(dir, { recursive: true, force: true });
});

/**
 * When each part of the smoke run happens, in seconds after the label by GitHub's clock; a part
 * left out never happens. `cleanup` deletes the working comment, `done` completes the run with `log`.
 */
type Factory = {
  working?: number;
  start?: number;
  reply?: number;
  cleanup?: number;
  done?: number;
  log?: string;
  /** The smoke run's run-name, when it isn't the smoke workflow's. */
  title?: string;
  /** When a reply from an older smoke run on #44 lands, as one that ran late. */
  stale?: number;
};

/** An older smoke run on #44, from before the canary's label. */
const OLD_RUN = 6990;

const WORKS: Factory = { working: 3, start: 20, reply: 60, cleanup: 65, done: 70 };

/** A smoke job's log, as Actions serves it, with `end` as its end step's lines. */
const jobLog = (end: string[] = []) =>
  [
    "2026-11-20T10:01:00.0000000Z ##[group]Run ./runner/action",
    "2026-11-20T10:01:01.0000000Z smoke on rubenterlingen/asf-demo#44, branch agent/44.",
    "2026-11-20T10:01:30.0000000Z I finished the smoke test.",
    "2026-11-20T10:01:40.0000000Z Post job cleanup.",
    ...end.map((line) => `2026-11-20T10:01:41.0000000Z ${line}`),
  ].join("\n");

/** Plays the receiver and the smoke run on #44, from the newest time `agent:smoke` was added. */
function factory(steps: Factory): void {
  const done = new Set<keyof Factory>();
  let working: Comment | undefined;
  let run: WorkflowRun | undefined;
  gh.onRequest = () => {
    const label = gh
      .subject(TICKET)
      .labelHistory.findLast((change) => change.action === "labeled" && change.label === SMOKE);
    if (!label) return;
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
    let when: string | undefined;
    if ((when = due("stale"))) {
      const tag = replyTag({
        run: `${String(OLD_RUN)}-1`,
        startedAt: when,
        mark: null,
        task: "smoke",
        tries: 1,
      });
      post(`I finished the smoke test.\n\n${tag}`, when);
    }
    if ((when = due("working"))) working = post(workingBody("Thinking…", "7001", { task: "smoke" }), when);
    if ((when = due("start"))) {
      run = gh.addRun(7001, "smoke", TICKET);
      run.title =
        steps.title ?? `smoke · ${ASF_REPO}#${String(TICKET)} · try 1 · comment ${String(working?.id ?? "")}`;
      run.startedAt = when;
    }
    if ((when = due("reply")) && run) {
      const tag = replyTag({
        run: `${String(run.id)}-1`,
        startedAt: when,
        mark: null,
        task: "smoke",
        tries: 1,
      });
      post(`I finished the smoke test.\n\n${tag}`, when);
    }
    if (due("cleanup")) {
      const subject = gh.subject(TICKET);
      subject.comments = subject.comments.filter((c) => c !== working);
    }
    if (due("done") && run) {
      run.status = "completed";
      run.log = steps.log ?? jobLog();
    }
  };
}

/** Starts runner/bin/canary.ts as the workflow does; `onSpawn` gets the process. */
function canary(
  onSpawn?: (child: ChildProcess) => void,
): Promise<{ code: number | null; output: string; summary: string }> {
  const summaryFile = join(dir, "summary.md");
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, "runner/bin/canary.ts")], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        GITHUB_API_URL: gh.url,
        GITHUB_REPOSITORY: ASF_REPO,
        GITHUB_STEP_SUMMARY: summaryFile,
        ASF_APP_CLIENT_ID: CLIENT_ID,
        ASF_APP_PRIVATE_KEY: APP_KEYS.privateKey,
        ASF_ACTIONS_TOKEN: ACTIONS_TOKEN,
        ASF_CANARY_POLL_MS: "1",
      },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    onSpawn?.(child);
    child.on("close", (code) => {
      let summary = "";
      try {
        summary = readFileSync(summaryFile, "utf8");
      } catch {
        // No summary written.
      }
      done({ code, output, summary });
    });
  });
}

/** The App took `agent:smoke` off #44 again, after it added it, and left none of the run's comments. */
function assertTidy(): void {
  assert.deepEqual(
    gh
      .subject(TICKET)
      .comments.filter((c) => c.author === BOT_LOGIN && !c.body.includes(`asf-reply ${String(OLD_RUN)}-`)),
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
  assert.equal(row(summary, "the smoke run's start"), "20 s");
  assert.equal(row(summary, "the reply"), "60 s");
  assert.equal(row(summary, "Working comment within 10 s of the label"), "pass");
  assert.equal(row(summary, "Reply within 3 minutes of the label"), "pass");
  assert.equal(row(summary, "No working comment left after the reply"), "pass");
  assert.equal(row(summary, "No Redis error in the smoke run's log"), "pass");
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
  assert.equal(row(summary, "the smoke run's start"), "20 s");
  assert.match(row(summary, "Reply within 3 minutes of the label") ?? "", /^fail/);
});

test("a working comment still on #44 after the reply's grace fails the canary", async () => {
  factory({ ...WORKS, cleanup: undefined });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.match(row(summary, "No working comment left after the reply") ?? "", /^fail/);
  assert.equal(row(summary, "No Redis error in the smoke run's log"), "pass");
});

test("a Redis error in the smoke run's end step fails the canary, and the summary names it", async () => {
  const error = "Releasing asf-route-rubenterlingen/asf-demo-44 failed: RedisError: Redis EVAL: 503 `a | b`";
  factory({ ...WORKS, log: jobLog([error]) });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(
    row(summary, "No Redis error in the smoke run's log"),
    "fail: 2026-11-20T10:01:41.0000000Z Releasing asf-route-rubenterlingen/asf-demo-44 failed: RedisError: Redis EVAL: 503 \\`a \\| b\\`",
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
  gh.addRun(OLD_RUN, "smoke", TICKET).status = "completed";
  factory({ ...WORKS, stale: 10 });

  const { code, output, summary } = await canary();

  assert.equal(code, 0, output);
  assertTidy();
  assert.equal(row(summary, "the reply"), "60 s");
  assert.equal(gh.replies(TICKET).length, 1, "the older run's reply stays: it isn't this canary's");
});

test("a smoke run that never completes fails the Redis check, as its log can't be read", async () => {
  factory({ ...WORKS, done: undefined });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(
    row(summary, "No Redis error in the smoke run's log"),
    "fail: run 7001 didn't complete within 3 minutes of the reply",
  );
});

test("a smoke run without the smoke workflow's run-name fails the Redis check: its reply isn't this canary's", async () => {
  factory({ ...WORKS, title: "Smoke" });

  const { code, summary } = await canary();

  assert.equal(code, 1);
  assert.equal(gh.subject(TICKET).labels.includes(SMOKE), false);
  assert.equal(row(summary, "Reply within 3 minutes of the label"), "fail: none came");
  assert.equal(
    row(summary, "No Redis error in the smoke run's log"),
    "fail: no smoke run of rubenterlingen/asf-demo#44 by its run-name since the label",
  );
});
