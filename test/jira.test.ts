// Jira as a ticket tracker, beside GitHub Issues: its webhook at the receiver, the router on a Jira
// ticket, and a run's begin and end on one, against the fake Jira and the fake GitHub.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { adfToMarkdown } from "../lib/adf.ts";
import { connectJira } from "../lib/jira.ts";
import { receiveJira } from "../lib/receiver.ts";
import { readTag } from "../lib/reply.ts";
import { BOT_LOGIN } from "./support/fake-github.ts";
import { JIRA_SITE, JIRA_TOKEN, SERVICE_ID } from "./support/fake-jira.ts";
import { REPO, World, type Job, type JobOptions, type Payload } from "./support/world.ts";

const KEY = "POR-1";

let world: World;
beforeEach(async () => {
  world = await World.create();
  world.gh.roles.set("ruben", "admin");
});
afterEach(async () => {
  await world.dispose();
});

/** Delivers a Jira webhook, signed, and waits for the runs it starts: the answer, and the lines it logged. */
async function deliver(payload: object, secret?: string): Promise<{ answer: string; line: string }> {
  const { body, headers } = world.jira.delivery(payload, secret);
  const request = new Request("https://factory.example/api/jira", { method: "POST", headers, body });
  const { response, routing } = await receiveJira(request, world.receiverConfig());
  return { answer: `${String(response.status)} ${await response.text()}`, line: (await routing) ?? "" };
}

/** `actor` changes a ticket's labels to `labels`, and Jira sends the webhook. */
function relabel(key: string, labels: string[], actor = "ruben-id") {
  const change = world.jira.setLabels(key, actor, labels);
  return deliver({
    webhookEvent: "jira:issue_updated",
    user: world.jira.userOf(actor),
    issue: world.jira.webhookIssue(key),
    changelog: { items: change.items },
  });
}

/** `actor` comments on a ticket, and Jira sends the webhook. */
function comment(key: string, text: string, actor = "ruben-id") {
  const made = world.jira.comment(key, actor, text);
  return deliver({
    webhookEvent: "comment_created",
    issue: world.jira.webhookIssue(key),
    comment: { id: made.id, author: world.jira.userOf(actor), updateAuthor: world.jira.userOf(actor) },
  });
}

/** The events the receiver started the factory's workflow for, as `<event> <action>`, from their inputs. */
const started = () =>
  world.gh.workflowRuns.map((run) => {
    const event = JSON.parse(run.inputs.trigger ?? "{}") as { event?: string; action?: string };
    return `${run.workflow} ${run.inputs.number ?? ""}: ${event.event ?? ""} ${event.action ?? ""}`;
  });

/**
 * Runs the job of the receiver's latest run, from its event, through its begin, and checks the
 * routing step started `task`.
 */
async function begin(task: string, number: number | string, claude?: JobOptions["claude"]): Promise<Job> {
  const run = world.gh.workflowRuns.at(-1);
  assert.ok(run, "the receiver started no run");
  run.status = "in_progress";
  const job = world.job({
    number,
    event: JSON.parse(run.inputs.trigger ?? "{}") as Partial<Payload>,
    runId: String(run.id),
    ...(claude ? { claude } : {}),
  });
  const exit = await job.begin();
  assert.equal(exit.code, 0, exit.output);
  assert.equal((job.state as { current?: { task: string } } | undefined)?.current?.task, task, exit.output);
  return job;
}

/** Runs a begun job to its end, and completes its run. */
async function finish(job: Job): Promise<void> {
  await job.run();
  const end = await job.end();
  assert.equal(end.code, 0, end.output);
  const run = world.gh.workflowRuns.find((r) => String(r.id) === job.runId);
  if (run) run.status = "completed";
}

test("the receiver takes Jira's webhook only with a good signature, and only for a project the factory's config has", async () => {
  world.jira.addIssue(KEY);
  world.jira.addIssue("OTHER-1");
  const labelled = (key: string) => ({
    webhookEvent: "jira:issue_updated",
    user: world.jira.userOf("ruben-id"),
    issue: world.jira.webhookIssue(key),
    changelog: { items: [{ field: "labels", fromString: "", toString: "agent:plan" }] },
  });

  assert.deepEqual(await deliver(labelled(KEY), "a wrong secret"), {
    answer: "401 Refused: the signature doesn't match.",
    line: "",
  });
  const unsigned = await receiveJira(
    new Request("https://factory.example/api/jira", { method: "POST", body: JSON.stringify(labelled(KEY)) }),
    world.receiverConfig(),
  );
  assert.equal(unsigned.response.status, 401);
  assert.equal(await unsigned.response.text(), "Refused: no X-Hub-Signature header.");
  const withoutSecret = { ...world.receiverConfig() };
  delete withoutSecret.jiraSecret;
  const unconfigured = await receiveJira(
    new Request("https://factory.example/api/jira", { method: "POST", body: JSON.stringify(labelled(KEY)) }),
    withoutSecret,
  );
  assert.equal(unconfigured.response.status, 401);
  assert.equal(
    await unconfigured.response.text(),
    "Refused: the receiver has no Jira webhook secret (JIRA_WEBHOOK_SECRET).",
  );
  assert.deepEqual(await deliver(labelled("OTHER-1")), {
    answer: "200 Ignored: The factory has no target repo for Jira project OTHER.",
    line: "",
  });
  assert.deepEqual(world.gh.workflowRuns, [], "neither starts a run");
});

test("Jira's issue and comment events each start a run: labels from the changelog, edits, comments", async () => {
  world.jira.addIssue(KEY, { labels: ["agent"] });
  world.jira.editDescription(KEY, "ruben-id");

  const edited = await deliver({
    webhookEvent: "jira:issue_updated",
    user: world.jira.userOf("ruben-id"),
    issue: world.jira.webhookIssue(KEY),
    changelog: {
      items: [
        { field: "labels", fromString: "agent needs-info", toString: "agent wontfix" },
        { field: "description", fromString: null, toString: null },
      ],
    },
  });
  assert.equal(edited.answer, `202 Accepted: jira:issue_updated on ${REPO}#${KEY}.`);
  assert.deepEqual(started(), [
    `factory.yml ${KEY}: issues labeled`,
    `factory.yml ${KEY}: issues unlabeled`,
    `factory.yml ${KEY}: issues edited`,
  ]);
  const routed = [];
  for (const run of world.gh.workflowRuns) {
    routed.push((await world.route(JSON.parse(run.inputs.trigger ?? "{}") as Payload)).output.trim());
  }
  assert.deepEqual(
    routed,
    [
      `Starting plan on ${REPO}#${KEY}, for its unanswered input.`,
      `Starting plan on ${REPO}#${KEY}, for its unanswered input.`,
      `Starting plan on ${REPO}#${KEY}, for its unanswered input.`,
    ],
    "each trigger reads the same state: the edit's unanswered input",
  );

  const created = await deliver({
    webhookEvent: "jira:issue_created",
    user: world.jira.userOf("ruben-id"),
    issue: world.jira.webhookIssue(KEY),
  });
  assert.match(
    created.line,
    /^Started a run for issues labeled on/,
    "a ticket created with `agent` is labeled with it",
  );

  const own = await relabel(KEY, ["agent", "agent:implement"], SERVICE_ID);
  assert.match(
    own.line,
    /^Ignored: the service account's own issues/,
    "the factory's own label starts nothing",
  );

  const nothing = await deliver({
    webhookEvent: "jira:issue_updated",
    user: world.jira.userOf("ruben-id"),
    issue: world.jira.webhookIssue(KEY),
    changelog: { items: [{ field: "assignee", fromString: null, toString: "Ruben" }] },
  });
  assert.equal(
    nothing.answer,
    `200 Ignored: jira:issue_updated on ${REPO}#${KEY} changes nothing the factory reads.`,
  );
});

test("a plan round on a Jira ticket: agent:plan starts plan on agent/POR-1, which writes to Jira through its tools", async () => {
  world.jira.addIssue(KEY, { summary: "Add a page", description: "A **page** for @Ruben." });
  const log = `${world.dir}/prompts.txt`;

  await relabel(KEY, ["agent", "agent:plan"]);

  assert.deepEqual(started(), [`factory.yml ${KEY}: issues labeled`, `factory.yml ${KEY}: issues labeled`]);
  const job = await begin("plan", KEY, {
    promptLog: log,
    commit: { file: "notes.md", content: "Notes" },
    tools: { calls: [{ name: "write_plan", args: { plan: "- Blue" } }] },
    reply: "Which **colour** should it be?",
  });
  assert.deepEqual(world.jira.working(KEY), [`${job.runId} Thinking…`], "the working comment is in Jira");
  await finish(job);

  const prompt = readFileSync(log, "utf8");
  assert.match(prompt, /^You're grilling ticket POR-1 in rubenterlingen\/portfolio/);
  assert.match(prompt, /<conversation kind="ticket" number="POR-1">/);
  assert.match(prompt, /<title>Add a page<\/title>\nA \*\*page\*\* for @Ruben\./, "the body as Markdown");
  assert.deepEqual(world.filesOn("agent/POR-1"), ["README.md", "notes.md"]);
  assert.deepEqual(world.jira.replies(KEY), ["Which **colour** should it be?"]);
  assert.deepEqual(world.jira.working(KEY), [], "End deleted the working comment");
  assert.equal(
    adfToMarkdown(world.jira.issue(KEY).description),
    "A **page** for @Ruben.\n\n## Plan\n\n- Blue",
    "the plan goes under the body's own text",
  );

  const reply = world.jira.issue(KEY).comments.at(-1);
  assert.ok(reply);
  assert.doesNotMatch(JSON.stringify(reply.body), /factory-reply/, "people never see the tag");
  const tag = readTag(world.jira.tagOf(reply) ?? "");
  assert.equal(tag.kind === "reply" && tag.tag.task, "plan", "the tag is the comment's property");
  assert.equal(tag.kind === "reply" && tag.tag.run, `${job.runId}-1`);
  assert.deepEqual(world.gh.subjects.size, 0, "nothing on GitHub Issues");
});

test("a comment the factory replied to is handled: the tag read back from its property marks it", async () => {
  world.jira.addIssue(KEY, { labels: ["agent", "agent:plan"] });
  await comment(KEY, "Blue, please.");
  const job = await begin("plan", KEY, { reply: "Blue it is." });
  await finish(job);

  // A person labels it again.
  world.jira.issue(KEY).labels.push("agent:plan");
  const second = world.job({
    number: KEY,
    event: { event: "issues", action: "labeled", label: "agent:plan", actor: "ruben-id" },
    claude: { promptLog: `${world.dir}/again.txt` },
  });
  await second.all();

  assert.match(
    readFileSync(`${world.dir}/again.txt`, "utf8"),
    /Human input no run has handled yet:\n\nNone\./,
    "the first run's reply, by its tag, handled the comment",
  );
});

test("a person who writes on a Jira ticket gives human input there; an app or a customer never does", async () => {
  world.jira.addIssue(KEY, { labels: ["agent"] });
  world.jira.addUser({ accountId: "bot-id", displayName: "Some app", accountType: "app" });
  world.jira.addUser({ accountId: "customer-id", displayName: "A customer", accountType: "customer" });
  world.jira.addUser({ accountId: "member-id", displayName: "A member" });

  for (const actor of ["bot-id", "customer-id"]) {
    await comment(KEY, "Do something.", actor);
    const run = world.gh.workflowRuns.at(-1);
    const { output } = await world.route(JSON.parse(run?.inputs.trigger ?? "{}") as Payload);
    assert.equal(output.trim(), `Ignored: ${actor} doesn't direct the factory on ${REPO}.`);
  }

  await comment(KEY, "Help me plan this.", "member-id");
  // Writing there is access enough: no admin call.
  const job = await begin("plan", KEY, { promptLog: `${world.dir}/prompt.txt`, reply: "Sure." });
  await finish(job);
  const prompt = readFileSync(`${world.dir}/prompt.txt`, "utf8");
  assert.match(
    prompt,
    /<comment author="Some app" may_direct="false" url="[^"]+" created="[^"]+" omitted="true"\/>/,
  );
  assert.match(prompt, /<comment author="A member" may_direct="true"[^>]*>\nHelp me plan this\./);
});

test("a service account's Bearer token works as well as Basic auth with its email", async () => {
  world.jira.addIssue(KEY);
  const tracker = connectJira(
    { kind: "jira", site: JIRA_SITE, project: "POR" },
    { token: JIRA_TOKEN, apiUrl: world.jira.url },
  );

  assert.equal(await tracker.accountId(), SERVICE_ID);
  await assert.rejects(
    connectJira(
      { kind: "jira", site: JIRA_SITE, project: "POR" },
      { token: "wrong", apiUrl: world.jira.url },
    ).accountId(),
    /401/,
  );
});

test("the go on Jira: plan hands off to implement, which goes on in the same run", async () => {
  world.jira.addIssue(KEY, { summary: "Add a page", description: "A page.\n\n## Plan\n\n- Blue" });
  world.jira.issue(KEY).labels.push("agent", "agent:plan");
  await comment(KEY, "Go.");

  const go = world.jira.issue(KEY).comments.findLast((c) => c.author === "ruben-id")?.id ?? "";
  const job = await begin("plan", KEY, {
    tasks: {
      plan: {
        tools: {
          calls: [
            { name: "set_labels", args: { add: ["planned"], remove: ["agent:plan"] } },
            {
              name: "reply",
              args: { text: "I wrote the plan in the ticket body, and I'm starting the implementation." },
            },
            {
              name: "hand_off",
              args: {
                task: "implement",
                approval: `https://${JIRA_SITE}/browse/${KEY}?focusedCommentId=${go}`,
              },
            },
          ],
        },
      },
      implement: { reply: "It's in place already." },
    },
  });
  await finish(job);

  assert.deepEqual(world.jira.replies(KEY), [
    "I wrote the plan in the ticket body, and I'm starting the implementation.",
    "It's in place already.",
  ]);
  assert.deepEqual(
    world.jira.issue(KEY).labels,
    ["agent", "planned"],
    "the task labels and agent:working are off",
  );
  assert.deepEqual(world.jira.working(KEY), []);
});

test("implement on a Jira ticket opens its PR with the key at the title's start, and replies in Jira", async () => {
  world.jira.addIssue(KEY, {
    summary: "Add a page",
    description: "Ticket details.",
    labels: ["agent", "agent:implement"],
  });
  const job = world.job({
    number: KEY,
    task: "implement",
    claude: {
      tasks: { implement: { commit: { file: "page.md", content: "A page" }, pr: "Add a page\n\nA page.\n" } },
    },
  });

  const { end } = await job.all();

  assert.equal(end.code, 0, end.output);
  const pr = [...world.gh.subjects.values()].find((s) => s.kind === "pr");
  assert.ok(pr);
  assert.deepEqual([pr.headRef, pr.title, pr.body], ["agent/POR-1", "POR-1 Add a page", "A page."]);
  const n = String(pr.number);
  assert.match(
    adfToMarkdown(world.jira.issue(KEY).description),
    new RegExp(`^Ticket details\\.\\n\\nPull request: \\[${REPO}#${n}\\]\\(.+/pull/${n}\\)$`),
  );
  const [reply] = world.jira.replies(KEY);
  assert.match(
    reply ?? "",
    new RegExp(
      `^I opened \\[rubenterlingen/portfolio#${n}\\]\\([^)]+/rubenterlingen/portfolio/pull/${n}\\)\\.$`,
    ),
    "on Jira, #N is no link: the PR line links to the PR",
  );
});

test("review reads the Jira ticket a PR names by its title's key, with its plan", async () => {
  world.jira.addIssue(KEY, { summary: "Add a page", description: "A page.\n\n## Plan\n\n- Blue" });
  world.branch("agent/POR-1");
  const pr = world.gh.addSubject(8, "pr", "agent/POR-1");
  pr.title = "POR-1 Add a page";
  const log = `${world.dir}/prompts.txt`;

  await world.job({ number: 8, task: "review", claude: { promptLog: log, complete: false } }).all();

  assert.match(
    readFileSync(log, "utf8"),
    /<ticket number="POR-1" url="https:\/\/rubenterlingen\.atlassian\.net\/browse\/POR-1">\n<title>Add a page<\/title>\n<body>\nA page\.\n\n## Plan\n\n- Blue\n<\/body>\n<\/ticket>/,
  );
});

test("a retro reads the Jira ticket its PR names, and files its target tickets in the default tracker", async () => {
  world.jira.addIssue(KEY, { summary: "Add a page", labels: ["agent", "planned"] });
  world.jira.setLabels(KEY, "ruben-id", ["agent", "planned", "needs-human"]);
  const pr = world.gh.addSubject(8, "pr", "agent/POR-1");
  pr.title = "POR-1 Add a page";
  world.gh.addCommit(8, "c1", "SUCCESS");
  pr.state = "MERGED";

  const closed = { event: "pull_request", action: "closed" };
  const routed = await world.route({ number: 8, ...closed });
  assert.match(routed.output, /Starting retro on .*#8 \(needs-human on its ticket\)/);

  const n = String(world.gh.nextNumber());
  const job = world.job({
    number: 8,
    event: closed,
    claude: {
      tools: {
        calls: [
          {
            name: "file_retro_ticket",
            args: { where: "target", title: "Ask before building", body: "The ticket needed a human." },
          },
        ],
      },
      reply: `I filed #${n}.`,
    },
  });
  assert.equal((await job.begin()).code, 0);
  await job.run();
  assert.match(readFileSync(`${job.agentDir}/inputs-0/ticket-POR-1.md`, "utf8"), /label="needs-human"/);
  assert.equal((await job.end()).code, 0);

  const filed = [...world.gh.subjects.values()].find((s) => s.kind === "ticket");
  assert.ok(filed, "the retro ticket is in GitHub Issues, portfolio's default ticket tracker");
  assert.deepEqual([filed.title, filed.labels], ["Ask before building", ["agent", "retro"]]);
  assert.deepEqual(world.gh.replies(8), [`I filed #${String(filed.number)}.`]);
  assert.deepEqual(
    world.jira.writes.filter((w) => w.startsWith("create")),
    [],
    "nothing filed in Jira",
  );
  assert.equal(
    world.gh.subject(8).comments.some((c) => c.author === BOT_LOGIN),
    true,
  );
});
