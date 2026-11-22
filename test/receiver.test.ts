// The webhook receiver: receive() on signed webhooks, in process, against the fake GitHub.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { configFromEnv, receive, type ReceiverConfig } from "../lib/receiver.ts";
import { APP_KEYS, ASF_REPO, BOT_LOGIN, CLIENT_ID, INSTALLATION_ID } from "./support/fake-github.ts";
import { REPO, World } from "./support/world.ts";

const SECRET = "webhook-secret";

let world: World;
let config: ReceiverConfig;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
  config = {
    secret: SECRET,
    clientId: CLIENT_ID,
    privateKey: APP_KEYS.privateKey,
    asfRepo: ASF_REPO,
    apiUrl: world.gh.url,
  };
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
  return new Request("https://asf.example/api/github", { method: "POST", headers, body });
}

const sender = (login: string) => ({ sender: { login } });

test("a human's comment on a factory ticket gets 👀 and goes to the router as its event", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Help me plan this.");

  const response = await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );

  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(world.gh.writes.toSorted(), [`dispatch ${ASF_REPO}`, `eyes ${comment.nodeId}`]);
  assert.deepEqual(world.gh.dispatches[0], {
    repo: ASF_REPO,
    event_type: "asf",
    client_payload: {
      repo: REPO,
      number: 7,
      kind: "ticket",
      event: "issue_comment",
      action: "created",
      actor: "ruben",
      label: null,
      comment_id: comment.id,
      review_id: null,
    },
  });
});

test("a human's label that starts a task gets 👀 on the ticket or PR and goes to the router", async () => {
  const labels = ["agent", "agent:plan", "agent:implement"];
  const tickets = labels.map((label, i) => {
    const ticket = world.gh.addSubject(10 + i, "ticket");
    ticket.labels.push(label);
    return ticket;
  });
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent");

  for (const [i, label] of labels.entries()) {
    const response = await receive(
      webhook("issues", {
        action: "labeled",
        issue: { number: 10 + i },
        label: { name: label },
        ...sender("ruben"),
      }),
      config,
    );
    assert.equal(response.status, 200);
  }
  await receive(
    webhook("pull_request", {
      action: "labeled",
      pull_request: { number: 8 },
      label: { name: "agent" },
      ...sender("ruben"),
    }),
    config,
  );

  const eyes = [{ content: "EYES", by: BOT_LOGIN }];
  assert.deepEqual(
    [...tickets, pr].map((s) => s.reactions),
    [eyes, eyes, eyes, eyes],
  );
  assert.deepEqual(
    world.gh.dispatches.map((d) => d.client_payload.label),
    [...labels, "agent"],
  );
});

test("👀 goes on all human input no reply has handled, and not on the App's own label", async () => {
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  const missed = world.gh.comment(8, "ruben", "An earlier thought.");
  world.gh.editBody(8, "ruben");
  const review = world.gh.review(8, "ruben", "Rename it.");
  const ticket = world.gh.addSubject(9, "ticket");
  ticket.labels.push("agent", "agent:plan");

  await receive(
    webhook("pull_request_review", {
      action: "submitted",
      pull_request: { number: 8 },
      review: { id: review.id },
      ...sender("ruben"),
    }),
    config,
  );
  await receive(
    webhook("issues", {
      action: "labeled",
      issue: { number: 9 },
      label: { name: "agent:plan" },
      ...sender(BOT_LOGIN),
    }),
    config,
  );

  const eyes = [{ content: "EYES", by: BOT_LOGIN }];
  assert.deepEqual([missed.reactions, pr.reactions, review.reactions], [eyes, eyes, eyes]);
  assert.deepEqual(ticket.reactions, []);
  assert.equal(world.gh.dispatches.length, 2, "the App's label still goes to the router");
});

test("input a run handled has no 👀 and gets none again, until a human edits it", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const handled = world.gh.comment(7, "ruben", "Handled by a run.", { eyes: true });
  await world.job({ number: 7 }).all();
  assert.deepEqual(handled.reactions, [], "the run took its 👀 off");
  const comment = world.gh.comment(7, "ruben", "One more thing.");
  const delivery = (id: number, action = "created") =>
    webhook("issue_comment", { action, issue: { number: 7 }, comment: { id }, ...sender("ruben") });

  await receive(delivery(comment.id), config);
  assert.deepEqual(handled.reactions, []);
  assert.deepEqual(comment.reactions, [{ content: "EYES", by: BOT_LOGIN }]);

  world.gh.editComment(handled, "ruben", "Handled, then edited.");
  await receive(delivery(handled.id, "edited"), config);
  assert.deepEqual(handled.reactions, [{ content: "EYES", by: BOT_LOGIN }]);
});

test("input a failed run took its 👀 off gets 👀 again with the next input: it's still unhandled", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const failed = world.gh.comment(7, "ruben", "A run failed on this.", { eyes: true });
  await world.job({ number: 7, try: 3, claude: { complete: false } }).all();
  assert.deepEqual(failed.reactions, []);
  const retry = world.gh.comment(7, "ruben", "Try again.");

  await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: retry.id },
      ...sender("ruben"),
    }),
    config,
  );

  const eyes = [{ content: "EYES", by: BOT_LOGIN }];
  assert.deepEqual([failed.reactions, retry.reactions], [eyes, eyes]);
});

test("input a stopped run saw gets 👀 again with the next input: it posted no reply", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const seen = world.gh.comment(7, "ruben", "A run started on this.");
  await world.job({ number: 7, task: "comment-response", interruptible: true }).begin();
  const next = world.gh.comment(7, "ruben", "And this.");

  await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: next.id },
      ...sender("ruben"),
    }),
    config,
  );

  const eyes = [{ content: "EYES", by: BOT_LOGIN }];
  assert.deepEqual([seen.reactions, next.reactions], [eyes, eyes]);
});

test("👀 an older run left on input it handled stays as it is, and the next run's end takes it off", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const old = world.gh.comment(7, "ruben", "Handled before 👀 meant working on it.");
  const rocket = world.gh.comment(7, "ruben", "Handled by a run that still gave 🚀.");
  await world.job({ number: 7 }).all();
  old.reactions.push({ content: "EYES", by: BOT_LOGIN });
  rocket.reactions.push({ content: "ROCKET", by: BOT_LOGIN });
  const comment = world.gh.comment(7, "ruben", "One more thing.");

  await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );
  assert.deepEqual(
    world.gh.writes.filter((w) => w.startsWith("eyes")),
    [`eyes ${comment.nodeId}`],
  );
  await world.job({ number: 7, task: "comment-response", interruptible: true }).all();

  assert.deepEqual(
    [old.reactions, rocket.reactions, comment.reactions],
    [[], [{ content: "ROCKET", by: BOT_LOGIN }], []],
  );
});

test("on a PR, a comment and a review go to the router as the PR's events", async () => {
  world.branch("agent/7");
  world.gh.addSubject(8, "pr", "agent/7");
  const comment = world.gh.comment(8, "ruben", "Why this name?");
  const review = world.gh.review(8, "ruben", "Rename it.");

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
    assert.equal((await receive(delivery, config)).status, 200);
  }

  const payloads = world.gh.dispatches.map((d) => d.client_payload);
  assert.deepEqual(
    payloads.map((p) => [p.kind, p.event, p.comment_id, p.review_id]),
    [
      ["pr", "issue_comment", comment.id, null],
      ["pr", "pull_request_review", null, review.id],
    ],
  );
});

test("the receiver asks for the App's slug once, and takes the target's installation from the delivery", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comments = [world.gh.comment(7, "ruben", "One."), world.gh.comment(7, "ruben", "Two.")];

  for (const comment of comments) {
    const delivery = webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    });
    assert.equal((await receive(delivery, config)).status, 200);
  }

  const calls = (call: string) => world.gh.appCalls.filter((c) => c === call).length;
  assert.equal(calls("GET /app"), 1);
  assert.equal(calls(`GET /repos/${REPO}/installation`), 0);
  assert.equal(world.gh.dispatches.length, 2);
});

test("the receiver revokes every token it made once it has answered, also for what it ignores", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(8, "ticket");
  const comment = world.gh.comment(7, "ruben", "Plan this.");

  await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );
  await receive(webhook("issues", { action: "edited", issue: { number: 8 }, ...sender("ruben") }), config);

  assert.equal(world.gh.dispatches.length, 1, "the dispatch had a live token");
  assert.notEqual(world.gh.tokens.size, 0);
  assert.equal([...world.gh.tokens.values()].includes(true), false);
});

test("the receiver's answer says how long each step took, for measuring 👀", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");

  const response = await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );

  const timing = response.headers.get("server-timing") ?? "";
  for (const step of ["connect", "read", "check", "eyes", "dispatch", "revoke", "total"]) {
    assert.match(timing, new RegExp(`(^|, )${step};dur=\\d+`), step);
  }
});

test("a failed 👀 after the dispatch still answers 200, so a redelivery can't start a second run", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const comment = world.gh.comment(7, "ruben", "Plan this.");
  world.gh.failEyes = true;

  const response = await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );

  assert.equal(response.status, 200);
  assert.match(await response.text(), /👀 failed/);
  assert.equal(world.gh.dispatches.length, 1);
  assert.deepEqual(comment.reactions, []);
});

test("a delivery without the right signature is refused and does nothing", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const payload = { action: "created", issue: { number: 7 }, comment: { id: 1 }, ...sender("ruben") };

  const wrong = await receive(webhook("issue_comment", payload, "not-the-secret"), config);
  const unsigned = await receive(webhook("issue_comment", payload, null), config);

  assert.equal(wrong.status, 401);
  assert.equal(unsigned.status, 401);
  assert.deepEqual(world.gh.writes, []);
});

test("what the router would ignore ends at the receiver, without a dispatch", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  world.gh.addSubject(8, "ticket");
  world.branch("agent/9");
  const fork = world.gh.addSubject(9, "pr", "agent/9");
  fork.fromFork = true;
  const note = world.gh.comment(7, BOT_LOGIN, "🤖 ASF finished replying.");

  const replies = await Promise.all([
    receive(webhook("ping", { zen: "Keep it logically awesome." }), config),
    receive(
      webhook("issue_comment", {
        action: "edited",
        issue: { number: 7 },
        comment: { id: note.id },
        ...sender(BOT_LOGIN),
      }),
      config,
    ),
    receive(webhook("issues", { action: "edited", issue: { number: 8 }, ...sender("ruben") }), config),
    receive(
      webhook("pull_request", { action: "edited", pull_request: { number: 9 }, ...sender("ruben") }),
      config,
    ),
  ]);

  assert.deepEqual(await Promise.all(replies.map(async (r) => `${String(r.status)} ${await r.text()}`)), [
    "200 Ignored: ping isn't about a ticket or PR.",
    `200 Ignored: the App's own issue_comment on ${REPO}#7.`,
    `200 Ignored: ${REPO}#8 isn't a factory ticket or PR.`,
    `200 Ignored: ${REPO}#9 is a PR from a fork.`,
  ]);
  assert.deepEqual(world.gh.dispatches, []);
  assert.deepEqual(world.gh.writes, [], "nothing ignored gets 👀");
});

test("the receiver's config comes from Vercel's environment, and names what's missing", () => {
  const env = {
    GITHUB_WEBHOOK_SECRET: SECRET,
    ASF_APP_CLIENT_ID: CLIENT_ID,
    ASF_APP_PRIVATE_KEY: "key",
    ASF_REPO: ASF_REPO,
  };

  assert.deepEqual(configFromEnv(env), {
    secret: SECRET,
    clientId: CLIENT_ID,
    privateKey: "key",
    asfRepo: ASF_REPO,
    apiUrl: "https://api.github.com",
  });
  assert.throws(() => configFromEnv({ ...env, ASF_REPO: "" }), /ASF_REPO is not set/);
});

test("agent added to a ticket with a task label gets no 👀: it starts nothing", async () => {
  const ticket = world.gh.addSubject(7, "ticket");
  ticket.labels.push("agent:plan", "agent");

  await receive(
    webhook("issues", {
      action: "labeled",
      issue: { number: 7 },
      label: { name: "agent" },
      ...sender("ruben"),
    }),
    config,
  );

  assert.deepEqual(ticket.reactions, []);
});

test("on a ticket from before the reply tags, 👀 goes only on input after the App's newest comment", async () => {
  world.gh.addSubject(7, "ticket").labels.push("agent");
  const old = world.gh.comment(7, "ruben", "From before ASF tagged its replies.");
  world.gh.comment(7, BOT_LOGIN, '🤖 ASF replied.\n\n<!-- asf-status {"v":1} -->');
  const comment = world.gh.comment(7, "ruben", "A new thought.");

  await receive(
    webhook("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { id: comment.id },
      ...sender("ruben"),
    }),
    config,
  );

  assert.deepEqual([old.reactions, comment.reactions], [[], [{ content: "EYES", by: BOT_LOGIN }]]);
});

test("a push to a factory PR goes to the router as pull_request synchronize, without 👀", async () => {
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent", "agent:review");

  const pushes = [];
  for (const login of ["ruben", BOT_LOGIN]) {
    const response = await receive(
      webhook("pull_request", { action: "synchronize", pull_request: { number: 8 }, ...sender(login) }),
      config,
    );
    pushes.push(`${String(response.status)} ${await response.text()}`.replace(/ \S+;dur=.*$/, ""));
  }

  assert.deepEqual(pushes, [
    `200 Forwarded: pull_request synchronize on ${REPO}#8.`,
    `200 Forwarded: pull_request synchronize on ${REPO}#8.`,
  ]);
  assert.deepEqual(
    world.gh.dispatches.map((d) => [d.client_payload.event, d.client_payload.action, d.client_payload.actor]),
    [
      ["pull_request", "synchronize", "ruben"],
      ["pull_request", "synchronize", BOT_LOGIN],
    ],
  );
  assert.deepEqual(pr.reactions, []);
});

test("agent:review gets 👀 on the PR; agent added beside it gets none, as it starts nothing", async () => {
  world.branch("agent/7");
  const pr = world.gh.addSubject(8, "pr", "agent/7");
  pr.labels.push("agent:review");
  const labeled = (name: string) =>
    receive(
      webhook("pull_request", {
        action: "labeled",
        pull_request: { number: 8 },
        label: { name },
        ...sender("ruben"),
      }),
      config,
    );

  await labeled("agent:review");
  const eyes = [...pr.reactions];
  pr.reactions.length = 0;
  pr.labels.push("agent");
  await labeled("agent");

  assert.deepEqual(eyes, [{ content: "EYES", by: BOT_LOGIN }]);
  assert.deepEqual(pr.reactions, []);
});

test("any PR's close goes to the router, whoever closes it, without 👀; a retro PR's ends here", async () => {
  world.gh.roles.set("visitor", "read");
  world.gh.addSubject(20, "pr", "feature/x").state = "CLOSED";
  world.gh.addSubject(21, "pr", "agent/retro-20").state = "MERGED";
  const close = (number: number) =>
    webhook("pull_request", { action: "closed", pull_request: { number }, ...sender("visitor") });

  const replies = [await receive(close(20), config), await receive(close(21), config)];

  assert.deepEqual(await Promise.all(replies.map(async (r) => `${String(r.status)} ${await r.text()}`)), [
    `200 Forwarded: pull_request closed on ${REPO}#20.`,
    `200 Ignored: ${REPO}#21 is retro's own PR, which gets no retro.`,
  ]);
  assert.deepEqual(world.gh.writes, [`dispatch ${ASF_REPO}`]);
});
