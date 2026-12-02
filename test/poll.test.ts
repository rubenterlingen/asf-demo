// How often a working run reads its subjects (Q287–Q289): a schedule of steps whose clock starts
// again at each input heard and each reply posted, a Jira subject at 30 s, and a guard that slows
// down, or waits, when GitHub's rate limit says so. On a fake clock, against a fake tracker.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { GitHubError, rateOf } from "../lib/github.ts";
import { intervalAt, Listener, parsePollSteps, POLL_STEPS, type Watched } from "../lib/listen.ts";
import { parseRepo } from "../lib/subject.ts";
import type { SubjectView, TicketTracker } from "../lib/tracker.ts";
import type { Trackers } from "../lib/trackers.ts";

const repo = parseRepo("rubenterlingen/portfolio");
const ticket: Watched = { ref: { repo, key: "7" }, kind: "ticket" };
const jira: Watched = { ref: { repo, key: "POR-1" }, kind: "ticket" };

/** A tracker whose polls the test sees, by subject, at the fake clock's time. */
function fakeTracker() {
  const polls: { key: string; at: number }[] = [];
  const answers: (() => { changed: boolean; share?: number })[] = [];
  let view: SubjectView | undefined;
  const tracker = {
    changed: (ref: { key: string }) => {
      polls.push({ key: ref.key, at: Date.now() });
      const next = answers.shift();
      return next ? Promise.resolve({ ...next(), tags: {} }) : Promise.resolve({ changed: false, tags: {} });
    },
    read: () => Promise.resolve(view),
    seen: () => Promise.resolve(),
    conditional: true,
    retryAfter: (error: unknown) => (error instanceof GitHubError ? error.retryAfterMs : undefined),
  } as unknown as TicketTracker;
  // Jira takes no conditional reads.
  const jiraTracker = { ...tracker, conditional: false };
  const trackers = {
    of: (ref: { key: string }) => (ref.key === jira.ref.key ? jiraTracker : tracker),
  } as unknown as Trackers;
  return {
    polls,
    trackers,
    /** The next poll's answer: what it says, or what it throws. */
    answer: (next: () => { changed: boolean; share?: number }) => answers.push(next),
    setView: (v: SubjectView) => (view = v),
  };
}

/** The gaps between the polls of `key`, in seconds. */
const gaps = (polls: { key: string; at: number }[], key = "7") => {
  const at = polls.filter((p) => p.key === key).map((p) => p.at);
  return at.slice(1).map((t, i) => (t - (at[i] ?? 0)) / 1000);
};

/** Moves the fake clock on by `ms`, a second at a time, letting each poll's promises settle. */
async function advance(ms: number): Promise<void> {
  for (let done = 0; done < ms; done += 1000) {
    mock.timers.tick(1000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
});
afterEach(() => {
  mock.timers.reset();
});

test("the schedule reads as steps of an interval and how long it lasts, the last for good; x works for ×", () => {
  assert.deepEqual(parsePollSteps(POLL_STEPS), [
    { everyMs: 5000, forMs: 300_000 },
    { everyMs: 10_000, forMs: 300_000 },
    { everyMs: 30_000 },
  ]);
  assert.deepEqual(parsePollSteps("5sx5m,30s"), [{ everyMs: 5000, forMs: 300_000 }, { everyMs: 30_000 }]);
  for (const junk of ["", "5s×5m", "30s,5s×5m", "fast", "0s"])
    assert.throws(() => parsePollSteps(junk), junk);
  const steps = parsePollSteps(POLL_STEPS);
  assert.equal(intervalAt(steps, 0), 5000);
  assert.equal(intervalAt(steps, 299_999), 5000);
  assert.equal(intervalAt(steps, 300_000), 10_000);
  assert.equal(intervalAt(steps, 600_000), 30_000);
  assert.equal(intervalAt(steps, 6 * 3_600_000), 30_000);
});

test("a working run polls every 5 s for 5 minutes, then 10 s for 5, then 30 s, and a reply posted starts the clock again", async () => {
  const fake = fakeTracker();
  const listener = new Listener();
  const watching = listener.watch({
    subjects: [ticket],
    trackers: fake.trackers,
    hear: () => Promise.resolve(true),
  });

  await advance(300_000);
  assert.ok(
    gaps(fake.polls).every((g) => g === 5),
    String(gaps(fake.polls)),
  );
  fake.polls.length = 0;
  await advance(300_000);
  assert.ok(
    gaps(fake.polls).every((g) => g === 10 || g === 5),
    String(gaps(fake.polls)),
  );
  assert.ok(gaps(fake.polls).filter((g) => g === 10).length >= 28);
  fake.polls.length = 0;
  await advance(120_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [30]);

  // A reply the factory posted.
  listener.restart();
  fake.polls.length = 0;
  await advance(60_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [5]);
  await watching.stop();
});

test("an input heard starts the clock again", async () => {
  const fake = fakeTracker();
  const listener = new Listener();
  const heard: string[] = [];
  const watching = listener.watch({
    subjects: [ticket],
    trackers: fake.trackers,
    hear: (_, entry) => {
      heard.push(entry.body);
      return Promise.resolve(true);
    },
  });
  // The first read is what was there before: an empty ticket.
  const empty = { comments: [], reviews: [], reviewComments: [] };
  const viewWith = (comments: { id: number; updatedAt: string; body: string }[]) =>
    ({
      kind: "ticket",
      open: true,
      labels: [],
      headRef: undefined,
      fromFork: false,
      readAt: new Date().toISOString(),
      replies: [],
      snapshot: {
        subject: { nodeId: "n", url: "u", editedAt: "1970-01-01T00:00:00.000Z" },
        ...empty,
        comments: comments.map((c) => ({
          id: c.id,
          nodeId: `c${String(c.id)}`,
          url: `u#${String(c.id)}`,
          createdAt: c.updatedAt,
          updatedAt: c.updatedAt,
        })),
      },
      conversation: comments.map((c) => ({
        kind: "comment",
        author: "ruben",
        body: c.body,
        url: `u#${String(c.id)}`,
        createdAt: c.updatedAt,
        mayDirect: true,
        byApp: false,
      })),
    }) as unknown as SubjectView;
  fake.setView(viewWith([]));
  fake.answer(() => ({ changed: true }));
  await advance(700_000);
  fake.polls.length = 0;
  await advance(60_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [30], "30 s by now");

  fake.setView(viewWith([{ id: 1, updatedAt: new Date().toISOString(), body: "Make it red." }]));
  fake.answer(() => ({ changed: true }));
  await advance(31_000);
  assert.deepEqual(heard, ["Make it red."]);
  fake.polls.length = 0;
  await advance(30_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [5], "the input started the clock again");
  await watching.stop();
});

test("a Jira subject is read every 30 s, beside a GitHub one on the schedule", async () => {
  const fake = fakeTracker();
  const watching = new Listener().watch({
    subjects: [ticket, jira],
    trackers: fake.trackers,
    hear: () => Promise.resolve(true),
  });
  await advance(120_000);
  assert.deepEqual([...new Set(gaps(fake.polls, "POR-1"))], [30]);
  assert.deepEqual([...new Set(gaps(fake.polls, "7"))], [5]);
  await watching.stop();
});

test("below 20% of the rate limit left, polling slows to 30 s until it recovers; a rate limit's wait is waited out", async () => {
  const fake = fakeTracker();
  const logged = mock.method(console, "log", () => undefined);
  const watching = new Listener().watch({
    subjects: [ticket],
    trackers: fake.trackers,
    hear: () => Promise.resolve(true),
  });
  await advance(10_000);
  fake.answer(() => ({ changed: false, share: 0.1 }));
  await advance(5000);
  fake.polls.length = 0;
  for (let i = 0; i < 3; i++) fake.answer(() => ({ changed: false, share: 0.1 }));
  await advance(90_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [30], "slow while it runs low");
  fake.answer(() => ({ changed: false, share: 0.9 }));
  await advance(30_000);
  fake.polls.length = 0;
  await advance(30_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [5], "back on the schedule once it recovered");

  // A secondary rate limit: wait as told.
  fake.answer(() => {
    throw new GitHubError("GET /x: 403 secondary rate limit", 403, 120_000);
  });
  await advance(5000);
  const held = fake.polls.length;
  await advance(115_000);
  assert.equal(fake.polls.length, held, "no poll while it waits");
  await advance(10_000);
  assert.ok(fake.polls.length > held, "polls again after the wait");
  assert.ok(
    logged.mock.calls.some((c) => String(c.arguments[0]).includes("rate limit: polling waits 120 s")),
  );
  await watching.stop();
});

test("GitHub's rate headers: the share left, and a 403 or 429's wait by retry-after or the reset", () => {
  const headers = (h: Record<string, string>) => new Headers(h);
  assert.deepEqual(rateOf(headers({ "x-ratelimit-remaining": "500", "x-ratelimit-limit": "5000" }), 200), {
    share: 0.1,
  });
  assert.deepEqual(rateOf(headers({ "retry-after": "60" }), 403), { retryAfterMs: 60_000 });
  assert.deepEqual(
    rateOf(
      headers({ "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "100" }),
      403,
      40_000,
    ),
    { share: 0, retryAfterMs: 60_000 },
  );
  assert.deepEqual(rateOf(headers({ "x-ratelimit-remaining": "10", "x-ratelimit-limit": "5000" }), 403), {
    share: 0.002,
  });
  assert.deepEqual(rateOf(headers({}), 404), {});
});

test("a rate limit's wait also slows polling to 30 s after it, until a probe shows the limit recovered", async () => {
  const fake = fakeTracker();
  mock.method(console, "log", () => undefined);
  const watching = new Listener().watch({
    subjects: [ticket],
    trackers: fake.trackers,
    hear: () => Promise.resolve(true),
  });
  await advance(10_000);
  fake.answer(() => {
    throw new GitHubError("GET /x: 429 too many requests", 429, 60_000);
  });
  await advance(5000);
  await advance(60_000);
  fake.polls.length = 0;
  await advance(90_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [30], "slow after the wait");
  fake.answer(() => ({ changed: false, share: 0.9 }));
  await advance(35_000);
  fake.polls.length = 0;
  await advance(30_000);
  assert.deepEqual([...new Set(gaps(fake.polls))], [5], "back on the schedule once it recovered");
  await watching.stop();
});
