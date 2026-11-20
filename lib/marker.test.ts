import assert from "node:assert/strict";
import { test } from "node:test";
import { diffInput, emptyMarker, parseMarker, renderStatus, startRun, type Item, type Snapshot } from "./marker.ts";

const item = (id: string, updatedAt: string, eyes = false): Item => ({ id, nodeId: `node-${id}`, updatedAt, eyes });
const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  subject: { nodeId: "node-subject", editedAt: null, humanEdit: false, eyes: false },
  comments: [],
  reviews: [],
  reviewComments: [],
  ...overrides,
});

test("a status comment round-trips its marker", () => {
  const marker = { ...emptyMarker(), runs: { smoke: 2 }, current: { task: "smoke", runId: "7" } };
  assert.deepEqual(parseMarker(renderStatus("**ASF** · running", marker)), marker);
});

test("a missing, broken or unknown marker reads as empty", () => {
  assert.deepEqual(parseMarker(undefined), emptyMarker());
  assert.deepEqual(parseMarker("<!-- asf-status {nope -->"), emptyMarker());
  assert.deepEqual(parseMarker('<!-- asf-status {"v":2} -->'), emptyMarker());
});

test("runs add up while there is no human input", () => {
  const first = startRun(emptyMarker(), snapshot(), "implement", "1");
  const second = startRun(first, snapshot(), "implement", "2");
  assert.deepEqual(second.runs, { implement: 2 });
  assert.deepEqual(second.current, { task: "implement", runId: "2" });
});

test("a new, edited or deleted comment is human input and resets every count", () => {
  const seen = startRun({ ...emptyMarker(), runs: { review: 3 } }, snapshot({ comments: [item("1", "a")] }), "implement", "1");
  for (const comments of [[item("1", "a"), item("2", "a")], [item("1", "b")], []]) {
    assert.equal(diffInput(seen, snapshot({ comments })).changed, true);
    assert.deepEqual(startRun(seen, snapshot({ comments }), "implement", "2").runs, { implement: 1 });
  }
});

test("only input with the router's 👀 is handled", () => {
  const { handled } = diffInput(emptyMarker(), snapshot({ comments: [item("1", "a", true), item("2", "a")], reviews: [item("3", "a", true)] }));
  assert.deepEqual(handled, ["node-1", "node-3"]);
});

test("a body edit counts only when a human made it", () => {
  const edited = (humanEdit: boolean) => snapshot({ subject: { nodeId: "node-subject", editedAt: "t", humanEdit, eyes: true } });
  assert.deepEqual(diffInput(emptyMarker(), edited(true)), { changed: true, handled: ["node-subject"] });
  assert.deepEqual(diffInput(emptyMarker(), edited(false)), { changed: false, handled: [] });
  assert.equal(startRun(emptyMarker(), edited(false), "plan", "1").body, null);
});
