// The ticket tracker interface (lib/tracker.ts), through its GitHub Issues implementation, against
// the fake GitHub: what Begin and End do on a ticket, by its key.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { connectAsApp, githubIssues } from "../lib/github.ts";
import { parseRepo } from "../lib/subject.ts";
import type { TicketTracker } from "../lib/tracker.ts";
import { APP_KEYS, CLIENT_ID } from "./support/fake-github.ts";
import { REPO, World } from "./support/world.ts";

let world: World;
let tracker: TicketTracker;
beforeEach(async () => {
  world = await World.create();
  const { gh } = await connectAsApp({
    apiUrl: world.gh.url,
    clientId: CLIENT_ID,
    privateKey: APP_KEYS.privateKey,
    repo: parseRepo(REPO),
  });
  tracker = githubIssues(gh);
});
afterEach(async () => {
  await world.dispose();
});

const key = (key: string) => ({ repo: parseRepo(REPO), key });

test("GitHub Issues reads and writes a ticket by its key: its issue number, as a string", async () => {
  const subject = world.gh.addSubject(7, "ticket");
  const ticket = key("7");

  const id = await tracker.comment(ticket, "I'll plan this ticket first.");
  await tracker.addLabel(ticket, "agent:plan");
  await tracker.editBody(ticket, "The page.\n\n## Plan\n\nBlue.");
  const view = await tracker.read(ticket);

  assert.equal(view.kind, "ticket");
  assert.deepEqual(view.labels, ["agent:plan"]);
  assert.deepEqual(world.gh.replies(7), ["I'll plan this ticket first."]);
  assert.equal(subject.body, "The page.\n\n## Plan\n\nBlue.");
  assert.equal(view.snapshot.subject.humanEdit, false, "the App's own edit of the body isn't human input");
  assert.equal(await tracker.removeLabel(ticket, "agent:plan"), true);
  assert.equal(await tracker.removeLabel(ticket, "agent:plan"), false, "only one caller takes a label off");
  await tracker.deleteComment(ticket, id);
  await tracker.deleteComment(ticket, id);
  assert.deepEqual(world.gh.replies(7), []);
});

test("a key GitHub Issues has no issue for, as Jira's PAY-123, is refused before any call", async () => {
  world.gh.addSubject(7, "ticket");

  for (const bad of ["PAY-123", "07", "7.0", ""]) {
    await assert.rejects(
      tracker.comment(key(bad), "Hi."),
      /GitHub Issues has no ticket '.*': its keys are issue numbers/,
    );
  }
  assert.deepEqual(world.gh.writes, []);
});
