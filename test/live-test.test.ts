// The live test end to end: runner/bin/live-test.ts as a process against the fake GitHub, as the
// test account, with the test playing the factory on asf-demo as the account's actions set it going.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { replyTag, WAITS_LINE, workingBody } from "../lib/reply.ts";
import {
  ACTIONS_TOKEN,
  ASF_REPO,
  BOT_LOGIN,
  FakeGitHub,
  TESTER_LOGIN,
  TESTER_TOKEN,
  type Comment,
  type Subject,
} from "./support/fake-github.ts";

const ROOT = resolve(import.meta.dirname, "..");

let gh: FakeGitHub;
let dir: string;
beforeEach(async () => {
  gh = new FakeGitHub(ASF_REPO);
  // A quarter second per timestamp, so a read every few seconds of GitHub's clock.
  gh.tickMs = 250;
  await gh.start();
  dir = mkdtempSync(join(tmpdir(), "asf-live-test-"));
  gh.artifactDir = join(dir, "artifacts");
});
afterEach(async () => {
  await gh.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** What the played factory gets wrong; by default nothing. */
type Faults = {
  /** Triage replies twice. */
  duplicate?: true;
  /** Triage's working comment comes this many seconds after `agent`. */
  triageWorking?: number;
  /** A comment response replies while implement works, and the comments don't wait. */
  besideImplement?: true;
  /** The review leaves no inline comment. */
  noInline?: true;
  /** The review never comes. */
  noReview?: true;
  /** The thread's comment response puts its working comment on the PR, as before #59, not in the thread. */
  thinkingOnPr?: true;
  /** The thread's comment response replies on the PR, not in the thread. */
  outsideThread?: true;
  /** The retro's working comment stays. */
  leftover?: true;
  /** Plan answers the go, but never adds agent:implement. */
  noHandOff?: true;
  /** Implement's reply says more than the PR line. */
  implementSays?: string;
  /** The comments wait without agent:input-pending. */
  noPending?: true;
  /** The comments wait, but implement's working comment never says so. */
  noWaitsLine?: true;
  /** Two comment responses answer the waiting comments. */
  twoAnswers?: true;
  /** agent:review lands on the PR this many seconds after it opened. */
  reviewLabelAfter?: number;
  /** The thread's run replies on the PR too. */
  alsoOnPr?: true;
  /** A ticket the retro files lacks the retro label. */
  unlabelledRetro?: true;
  /** The retro replies this many seconds after the PR's close. */
  retroAfter?: number;
  /** The retro files nothing. */
  retroFilesNothing?: true;
  /** The retro's agent was refused its inputs, as Copilot without --allow-all-paths is. */
  retroDenied?: true;
  /** The retro's run uploads no log. */
  retroNoLog?: true;
};

/** One step of a played run: when, in seconds after its trigger, and what it does then. */
type Step = [seconds: number, act: (at: string) => void];
/** A played run: when its trigger happened, in ms by the fake's clock, and its steps. */
type Run = { name: string; trigger: () => number | undefined; steps: Step[] };

const ms = Date.parse;
let runIds = 7000;
/** A run's reply tag; the run uploads its log, `log` or a clean one, unless `log` is null. */
const tag = (
  task: string,
  at: string,
  log: string | null = "Agent started\n<promise>COMPLETE</promise>\n",
) => {
  const run = `${String(++runIds)}-1`;
  if (log !== null) {
    const artifact = join(gh.artifactDir, `sandcastle-log-${run}`);
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(artifact, "run.log"), log);
  }
  return replyTag({ run, startedAt: at, mark: null, task, tries: 1 });
};

/** Posts as the App, at `at` by GitHub's clock. */
function post(number: number, body: string, at: string): Comment {
  const comment = gh.comment(number, BOT_LOGIN, body);
  comment.createdAt = comment.updatedAt = at;
  return comment;
}
const remove = (number: number, comment: Comment | undefined) => {
  const subject = gh.subject(number);
  subject.comments = subject.comments.filter((c) => c !== comment);
  for (const review of subject.reviews) review.comments = review.comments.filter((c) => c !== comment);
};
function label(number: number, name: string, at: string, action: "labeled" | "unlabeled" = "labeled"): void {
  const subject = gh.subject(number);
  subject.labels = subject.labels.filter((l) => l !== name);
  if (action === "labeled") subject.labels.push(name);
  subject.labelHistory.push({ action, label: name, actor: BOT_LOGIN, createdAt: at });
}
const iso = (at: number) => new Date(at).toISOString();

/** The test account's ticket, once it opened one. */
const ticket = (): Subject | undefined =>
  [...gh.subjects.values()].find((s) => s.kind === "ticket" && s.author === TESTER_LOGIN);
/** When `name` was first added to a subject, in ms, by `actor` when given. */
const labeledAt = (subject: Subject | undefined, name: string, actor?: string) => {
  const change = subject?.labelHistory.find(
    (c) => c.action === "labeled" && c.label === name && (!actor || c.actor === actor),
  );
  return change && ms(change.createdAt);
};
const testerComments = (subject: Subject | undefined) =>
  subject?.comments.filter((c) => c.author === TESTER_LOGIN) ?? [];

/** Plays the factory on the test account's ticket and its PR, with `faults`. */
function factory(faults: Faults = {}): void {
  let pr: Subject | undefined;
  /** Each run's working comment, by its run's name. */
  const working = new Map<string, Comment>();
  let building: Comment | undefined;
  let implemented: number | undefined;
  let inline: Comment | undefined;
  let threadWorking: Comment | undefined;
  let retroWorking: Comment | undefined;
  let waited = false;
  let retroReply = "Nothing to improve from this PR.";
  const t = () => ticket()?.number ?? 0;

  const runs: Run[] = [
    {
      name: "triage",
      trigger: () => labeledAt(ticket(), "agent", TESTER_LOGIN),
      steps: [
        [
          faults.triageWorking ?? 2,
          (at) => working.set("triage", post(t(), workingBody("Thinking…", "7101", { task: "triage" }), at)),
        ],
        [
          29,
          (at) => {
            label(t(), "agent:plan", at);
          },
        ],
        [30, (at) => post(t(), `Sending this to plan.\n\n${tag("triage", at)}`, at)],
        ...(faults.duplicate
          ? [[31, (at: string) => post(t(), `Sending this to plan.\n\n${tag("triage", at)}`, at)] as Step]
          : []),
        [
          32,
          () => {
            remove(t(), working.get("triage"));
          },
        ],
      ],
    },
    {
      name: "plan",
      trigger: () => labeledAt(ticket(), "agent:plan", BOT_LOGIN),
      steps: [
        [2, (at) => working.set("plan", post(t(), workingBody("Thinking…", "7102", { task: "plan" }), at))],
        [40, (at) => post(t(), `1. What should it say?\n\n${tag("plan", at)}`, at)],
        [
          41,
          () => {
            remove(t(), working.get("plan"));
          },
        ],
      ],
    },
    {
      name: "plan's go",
      trigger: () => {
        const go = testerComments(ticket())[0];
        return go && ms(go.createdAt);
      },
      steps: [
        [2, (at) => working.set("go", post(t(), workingBody("Thinking…", "7103", { task: "plan" }), at))],
        [
          38,
          (at) => {
            if (!faults.noHandOff) label(t(), "agent:implement", at);
          },
        ],
        [40, (at) => post(t(), `I'm starting the implementation.\n\n${tag("plan", at)}`, at)],
        [
          41,
          () => {
            remove(t(), working.get("go"));
          },
        ],
      ],
    },
    {
      name: "implement",
      trigger: () => labeledAt(ticket(), "agent:implement", BOT_LOGIN),
      steps: [
        [3, (at) => (building = post(t(), workingBody("Building…", "7104", { task: "implement" }), at))],
        [
          45,
          (at) => {
            pr = gh.addSubject(gh.nextNumber(), "pr", `agent/${String(t())}`);
            pr.author = BOT_LOGIN;
            pr.createdAt = at;
            pr.body = `Closes #${String(t())}`;
            label(pr.number, "agent", at);
            if (!faults.reviewLabelAfter) label(pr.number, "agent:review", at);
          },
        ],
        ...(faults.reviewLabelAfter
          ? [
              [
                45 + faults.reviewLabelAfter,
                (at: string) => {
                  if (pr) label(pr.number, "agent:review", at);
                },
              ] as Step,
            ]
          : []),
        [
          50,
          (at) => {
            const says = faults.implementSays ?? `I opened #${String(pr?.number)}.`;
            post(t(), `${says}\n\n${tag("implement", at)}`, at);
            implemented = ms(at);
          },
        ],
        [
          51,
          () => {
            remove(t(), building);
          },
        ],
      ],
    },
    {
      name: "input that waits",
      trigger: () => {
        const comment = testerComments(ticket()).find(
          (c) => building && ms(c.createdAt) > ms(building.createdAt) && implemented === undefined,
        );
        return comment && ms(comment.createdAt);
      },
      steps: faults.besideImplement
        ? [[5, (at) => post(t(), `Noted.\n\n${tag("comment-response", at)}`, at)]]
        : [
            [
              1,
              (at) => {
                waited = true;
                if (!faults.noPending) label(t(), "agent:input-pending", at);
                if (building && !faults.noWaitsLine)
                  gh.editComment(
                    building,
                    BOT_LOGIN,
                    workingBody("Building…", "7104", { task: "implement", waits: true }),
                  );
              },
            ],
          ],
    },
    {
      name: "the waiting input's comment response",
      // The end of implement's run sends on the input that waited for it.
      trigger: () => (waited ? implemented : undefined),
      steps: [
        [
          2,
          (at) => {
            if (!faults.noPending) label(t(), "agent:input-pending", at, "unlabeled");
          },
        ],
        [
          4,
          (at) =>
            working.set(
              "waiting",
              post(t(), workingBody("Thinking…", "7105", { task: "comment-response" }), at),
            ),
        ],
        [30, (at) => post(t(), `Kept it short, and it says weekly.\n\n${tag("comment-response", at)}`, at)],
        ...(faults.twoAnswers
          ? [[33, (at: string) => post(t(), `Also weekly.\n\n${tag("comment-response", at)}`, at)] as Step]
          : []),
        [
          31,
          () => {
            remove(t(), working.get("waiting"));
          },
        ],
      ],
    },
    {
      name: "review",
      trigger: () => labeledAt(pr, "agent:review"),
      steps: faults.noReview
        ? []
        : [
            [
              2,
              (at) =>
                working.set(
                  "review",
                  post(pr?.number ?? 0, workingBody("Reviewing…", "7106", { task: "review" }), at),
                ),
            ],
            [
              20,
              (at) => {
                if (!pr) return;
                const review = gh.review(
                  pr.number,
                  BOT_LOGIN,
                  `**1 · Standards** A finding.\n\n${tag("review", at)}`,
                );
                review.createdAt = at;
                if (!faults.noInline) inline = gh.inlineComment(pr.number, review, "**1 · Standards** Here.");
              },
            ],
            [
              21,
              () => {
                remove(pr?.number ?? 0, working.get("review"));
              },
            ],
          ],
    },
    {
      name: "the thread's comment response",
      trigger: () => {
        const reply = pr?.reviews.flatMap((r) => r.comments).find((c) => c.author === TESTER_LOGIN);
        return reply && ms(reply.createdAt);
      },
      steps: [
        [
          2,
          (at) => {
            if (!pr || !inline) return;
            const body = workingBody("Thinking…", "7107", { task: "comment-response" });
            threadWorking = faults.thinkingOnPr
              ? post(pr.number, body, at)
              : gh.reviewComment(pr.number, BOT_LOGIN, body, { replyTo: inline.id });
            threadWorking.createdAt = at;
          },
        ],
        [
          30,
          (at) => {
            if (!pr || !inline) return;
            const body = `Because it's shorter.\n\n${tag("comment-response", at)}`;
            if (faults.outsideThread) post(pr.number, body, at);
            else gh.reviewComment(pr.number, BOT_LOGIN, body, { replyTo: inline.id }).createdAt = at;
            // The same run's tag, on the PR itself.
            if (faults.alsoOnPr) post(pr.number, body, at);
          },
        ],
        [
          31,
          () => {
            remove(pr?.number ?? 0, threadWorking);
          },
        ],
      ],
    },
    {
      name: "retro",
      trigger: () => (pr?.closedAt ? ms(pr.closedAt) : undefined),
      steps: [
        [
          3,
          (at) =>
            (retroWorking = post(
              pr?.number ?? 0,
              workingBody("Looking back…", "7108", { task: "retro" }),
              at,
            )),
        ],
        // As the retro's prompt says: tickets for the target repo name the PR as #N, the retro
        // PR closes some of them, the factory's tickets have the PR's URL in backticks, and the
        // reply names the target's tickets and the retro PR.
        [
          70,
          (at) => {
            if (!pr || faults.retroFilesNothing) return;
            const file = (body: string, labels = ["agent", "retro"]) => {
              const filed = gh.addSubject(gh.nextNumber(), "ticket");
              filed.author = BOT_LOGIN;
              filed.createdAt = at;
              filed.body = body;
              for (const name of labels) label(filed.number, name, at);
              return filed.number;
            };
            const prUrl = pr.url;
            const wrong = `What went wrong on #${String(pr.number)}.`;
            const closed = file(wrong);
            const open = file(wrong, faults.unlabelledRetro ? ["agent"] : undefined);
            const retroPr = gh.addSubject(gh.nextNumber(), "pr", `agent/retro-${String(pr.number)}`);
            retroPr.author = BOT_LOGIN;
            retroPr.createdAt = at;
            retroPr.body = `Closes #${String(closed)}`;
            file(`Check the plan first.\n\n\`${prUrl}\``);
            retroReply = `I filed #${String(closed)} and #${String(open)}, and opened #${String(retroPr.number)} for #${String(closed)}.`;
          },
        ],
        [
          faults.retroAfter ?? 80,
          (at) => {
            const log = faults.retroNoLog
              ? null
              : faults.retroDenied
                ? "Bash(cat /home/runner/work/_temp/inputs/README.md)\nThe runtime denied every read of the inputs.\n"
                : undefined;
            post(pr?.number ?? 0, `${retroReply}\n\n${tag("retro", at, log)}`, at);
          },
        ],
        ...(faults.leftover
          ? []
          : [
              [
                (faults.retroAfter ?? 80) + 1,
                () => {
                  remove(pr?.number ?? 0, retroWorking);
                },
              ] as Step,
            ]),
      ],
    },
  ];

  const done = new Set<string>();
  gh.onRequest = () => {
    for (const run of runs) {
      const from = run.trigger();
      if (from === undefined) continue;
      run.steps.forEach(([seconds, act], i) => {
        const id = `${run.name} ${String(i)}`;
        if (done.has(id) || gh.time < from + seconds * 1000) return;
        done.add(id);
        act(iso(from + seconds * 1000));
      });
    }
  };
}

/** Starts runner/bin/live-test.ts as the workflow does; `onSpawn` gets the process. */
function liveTest(
  onSpawn?: (child: ChildProcess) => void,
): Promise<{ code: number | null; output: string; summary: string }> {
  const summaryFile = join(dir, "summary.md");
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, "runner/bin/live-test.ts")], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        GITHUB_API_URL: gh.url,
        GITHUB_REPOSITORY: ASF_REPO,
        GITHUB_STEP_SUMMARY: summaryFile,
        ASF_TESTER_TOKEN: TESTER_TOKEN,
        ASF_ACTIONS_TOKEN: ACTIONS_TOKEN,
        ASF_LIVE_TEST_POLL_MS: "1",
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

/** Everything the pass opened, and the factory opened for it, is closed; tickets as not planned, branches gone. */
function assertTidy(): void {
  for (const subject of gh.subjects.values()) {
    assert.notEqual(subject.state, "OPEN", `#${String(subject.number)} is closed`);
    if (subject.kind === "ticket")
      assert.equal(subject.stateReason, "not_planned", `#${String(subject.number)} as not planned`);
    if (subject.kind === "pr")
      assert.ok(gh.deletedBranches.includes(subject.headRef ?? ""), `${String(subject.headRef)} is deleted`);
  }
}

/** The summary's row for a check, as `<time> | <result>`, or its result alone without a time. */
const row = (summary: string, check: string) => {
  const cells = summary
    .split("\n")
    .find((line) => line.startsWith(`| ${check} |`))
    ?.split(/(?<!\\)\|/)
    .slice(2, -1)
    .map((cell) => cell.trim())
    .filter(Boolean);
  return cells?.join(" | ");
};

/** The check rows that didn't pass, as `<check>: <result>`. */
const notPassed = (summary: string) =>
  (summary.split("\n### ")[0] ?? "")
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.startsWith("| Check") && !line.startsWith("| ---"))
    .map((line) => line.split(/(?<!\\)\|/).map((c) => c.trim()))
    .filter((cells) => !cells.at(-2)?.startsWith("pass"))
    .map((cells) => `${cells[1] ?? ""}: ${cells.at(-2) ?? ""}`);

test("a pass where the factory gets every conversation right passes, and closes everything it opened", async () => {
  factory();

  const { code, output, summary } = await liveTest();

  assert.equal(code, 0, output);
  assert.deepEqual(notPassed(summary), []);
  assertTidy();
  assert.ok(gh.repoLabels.has("live-test"), "the label is made when missing");
  const opened = ticket();
  assert.deepEqual(opened?.labels.includes("live-test"), true);
  assert.equal(row(summary, "Triage: working comment within 10 s of agent"), "2 s | pass");
  assert.equal(row(summary, "Triage: reply within 3 minutes of agent"), "30 s | pass");
  assert.equal(row(summary, "Triage adds agent:plan"), "29 s | pass");
  assert.equal(row(summary, "Plan: reply within 4 minutes of agent:plan"), "40 s | pass");
  assert.equal(row(summary, "Implement: reply within 5 minutes of agent:implement"), "50 s | pass");
  assert.equal(row(summary, 'Implement\'s reply is "I opened #N." alone'), "pass");
  assert.equal(row(summary, `Implement's working comment says "${WAITS_LINE}"`), "pass");
  assert.equal(row(summary, "No comment response beside implement"), "pass");
  assert.equal(
    row(
      summary,
      "The waiting comments' comment response: working comment within 10 s of agent:input-pending off",
    ),
    "2 s | pass",
  );
  assert.equal(row(summary, "One comment response answers both waiting comments"), "pass");
  assert.equal(row(summary, "Review: reply within 3 minutes of agent:review on the PR"), "20 s | pass");
  assert.equal(row(summary, "The thread's answer is in the thread"), "pass");
  assert.equal(row(summary, "Retro: reply within 5 minutes of the PR's close"), "80 s | pass");
  assert.equal(
    row(summary, "The retro's tickets carry agent and retro"),
    "pass: it filed 3: #102, #103, #105",
  );
  assert.equal(row(summary, "No working comment left"), "pass");
  assert.equal(row(summary, "No duplicate answers"), "pass");
  assert.equal(row(summary, "No permission denial in the agents' logs"), "pass: 8 logs");
  // The test account did what a person does, with its own token.
  assert.deepEqual(
    gh.labelEvents.filter((e) => e.actor === TESTER_LOGIN).map((e) => `${e.action} ${e.label}`),
    ["labeled agent"],
  );
  assert.deepEqual(
    testerComments(opened).map((c) => c.body),
    [
      "Your recommendations are fine. Looks good, go.",
      "Keep it to a few lines.",
      "And say that it runs weekly.",
    ],
  );
  // The conversation's shape: who, what, where.
  const shape = summary.split("### The conversation")[1] ?? "";
  for (const line of [
    "| asf-tester | opened the ticket | #100 |",
    "| asf-demo[bot] | reply, task=triage | #100 |",
    "| asf-demo[bot] | added agent:plan | #100 |",
    "| asf-demo[bot] | working comment, task=implement | #100 |",
    "| asf-demo[bot] | reply, task=review | #101 review |",
    "| asf-tester | replied in a review thread | #101 thread |",
    "| asf-demo[bot] | reply, task=comment-response | #101 thread |",
    "| asf-demo[bot] | reply, task=retro | #101 |",
  ]) {
    assert.ok(shape.includes(line), `${line} in\n${shape}`);
  }
  assert.match(shape, /^\| 0 s \| asf-tester \| opened the ticket \| #100 \|$/m);
});

test("a duplicate answer fails the pass, and it still closes everything", async () => {
  factory({ duplicate: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "No duplicate answers: fail: 2 triage replies after the test account added agent",
  ]);
});

test("a comment response beside implement fails the pass", async () => {
  factory({ besideImplement: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.equal(
    row(summary, "No comment response beside implement"),
    "fail: 1 replied while implement worked",
  );
  assert.equal(row(summary, "agent:input-pending while the comments wait"), "fail: never added");
});

test("an answer outside the review thread fails the pass", async () => {
  factory({ outsideThread: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "The thread's answer is in the thread: fail: on the PR",
    "No reply on the PR itself from the thread's run: fail: 1 there",
  ]);
});

test("a working comment left after the last reply fails the pass", async () => {
  factory({ leftover: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), ["No working comment left: fail: left after 60 s: retro on the PR"]);
});

test("a working comment later than 10 s after its event fails the pass, and the summary has its time", async () => {
  factory({ triageWorking: 15 });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), ["Triage: working comment within 10 s of agent: fail"]);
  assert.equal(row(summary, "Triage: working comment within 10 s of agent"), "15 s | fail");
});

test("a missing reply fails the pass and ends the conversation; the PR it closes gets its retro's tickets closed too", async () => {
  factory({ noReview: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "Review: working comment within 10 s of agent:review on the PR: fail: none came",
    "Review: reply within 3 minutes of agent:review on the PR: fail: none came",
  ]);
  assert.equal(
    row(summary, "Retro: reply within 5 minutes of the PR's close"),
    undefined,
    "no retro scenario",
  );
});

test("a review without inline comments skips the thread, and the pass still passes", async () => {
  factory({ noInline: true });

  const { code, output, summary } = await liveTest();

  assert.equal(code, 0, output);
  assertTidy();
  assert.equal(
    row(summary, "The thread's answer is in the thread"),
    "skipped: the review left no inline comment",
  );
});

test("a comment response whose working comment is on the PR, not in the thread, passes too", async () => {
  factory({ thinkingOnPr: true });

  const { code, output, summary } = await liveTest();

  assert.equal(code, 0, output);
  assertTidy();
  assert.equal(
    row(summary, "The thread's comment response: working comment within 10 s of the reply in the thread"),
    "2 s | pass",
  );
});

test("a cancelled pass closes the ticket, the PR and its branch within the 10 s Actions gives it", async () => {
  factory();

  const { code } = await liveTest((child) => {
    const timer = setInterval(() => {
      if ([...gh.subjects.values()].some((s) => s.kind === "pr")) {
        clearInterval(timer);
        // 1.5 s a call from here on, as a slow GitHub: Actions kills the job 10 s after the
        // signal, so the tidy-up has a few rounds of calls, made at once where they can be.
        gh.latencyMs = 1500;
        child.kill("SIGINT");
        setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
      }
    }, 5);
  });

  assert.equal(code, 1, "the pass ended on its own, before the kill");
  assertTidy();
});

test("implement's reply that says more than the PR line fails the pass; the PR is still found by its branch", async () => {
  factory({ implementSays: "I opened #101, and wrote the docs." });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    'Implement\'s reply is "I opened #N." alone: fail: I opened #101, and wrote the docs.',
  ]);
});

test("comments that wait without agent:input-pending fail the pass", async () => {
  factory({ noPending: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), ["agent:input-pending while the comments wait: fail: never added"]);
});

test("a working comment that never says the comments wait fails the pass", async () => {
  factory({ noWaitsLine: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    `Implement's working comment says "${WAITS_LINE}": fail: never seen`,
  ]);
});

test("no agent:implement after the go fails the pass and ends the conversation", async () => {
  factory({ noHandOff: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "agent:implement added after the go: fail: not within 4 minutes of the go",
  ]);
});

test("two comment responses for the waiting comments fail the pass", async () => {
  factory({ twoAnswers: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "One comment response answers both waiting comments: fail: 2 replies",
    "No duplicate answers: fail: 2 comment-response replies after the test account commented while implement works",
  ]);
});

test("the thread's run replying on the PR too fails the pass", async () => {
  factory({ alsoOnPr: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "No reply on the PR itself from the thread's run: fail: 1 there",
    "No duplicate answers: fail: 2 comment-response replies after the test account replied in a review thread",
  ]);
});

test("a retro ticket without agent and retro fails the pass", async () => {
  factory({ unlabelledRetro: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "The retro's tickets carry agent and retro: fail: it filed 3; not on #103",
  ]);
});

test("a retro that files nothing passes, and the summary says so", async () => {
  factory({ retroFilesNothing: true });

  const { code, output, summary } = await liveTest();

  assert.equal(code, 0, output);
  assert.equal(row(summary, "The retro's tickets carry agent and retro"), "pass: it filed none");
});

test("a review is timed from agent:review, also when the label lands after the PR was first read", async () => {
  factory({ reviewLabelAfter: 45 });

  const { code, output, summary } = await liveTest();

  assert.equal(code, 0, output);
  assert.equal(row(summary, "Review: working comment within 10 s of agent:review on the PR"), "2 s | pass");
});

test("a retro later than its limit fails the pass; the tidy-up waits for it, and closes its tickets", async () => {
  factory({ retroAfter: 400 });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), ["Retro: reply within 5 minutes of the PR's close: fail: none came"]);
});

test("a retro whose agent was refused a permission fails the pass, though it replied", async () => {
  factory({ retroDenied: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assertTidy();
  assert.deepEqual(notPassed(summary), [
    "No permission denial in the agents' logs: fail: retro: The runtime denied every read of the inputs.",
  ]);
});

test("a run without its log fails the pass: its permissions can't be checked", async () => {
  factory({ retroNoLog: true });

  const { code, summary } = await liveTest();

  assert.equal(code, 1);
  assert.deepEqual(notPassed(summary), ["No permission denial in the agents' logs: fail: retro: no log"]);
});
