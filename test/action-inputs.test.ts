// factory.yml and the action it calls agree on the action's inputs: what actionlint checks in CI,
// here in `npm test`, so an agent that can't push workflow files sees the mismatch in its checkout.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const indentOf = (line: string) => line.length - line.trimStart().length;

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").split("\n");

/** The action's inputs, each with whether it's `required: true`. */
function declared(): Map<string, boolean> {
  const lines = read("runner/action/action.yml");
  const inputs = new Map<string, boolean>();
  let name: string | undefined;
  for (const line of lines.slice(lines.indexOf("inputs:") + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([\w-]+):/.exec(line);
    if (key?.[1]) inputs.set((name = key[1]), false);
    else if (name && /^ {4}required: true\b/.test(line)) inputs.set(name, true);
  }
  return inputs;
}

/** The inputs factory.yml passes in the `with:` of its `uses: ./runner/action` step. */
function passed(): string[] {
  const lines = read(".github/workflows/factory.yml");
  const uses = lines.findIndex((line) => /^\s*- uses: \.\/runner\/action\s*$/.test(line));
  assert.notEqual(uses, -1, "factory.yml has no `uses: ./runner/action` step");
  const step = lines.slice(uses + 1);
  const withAt = step.findIndex((line) => /^\s+with:\s*$/.test(line));
  assert.notEqual(withAt, -1, "factory.yml's `uses: ./runner/action` step has no `with:`");
  const indent = indentOf(step[withAt] ?? "") + 2;
  const keys: string[] = [];
  for (const line of step.slice(withAt + 1)) {
    if (line.trim() === "") continue;
    if (indentOf(line) < indent) break;
    const key = /^\s*([\w-]+):/.exec(line);
    if (key?.[1] && indentOf(line) === indent) keys.push(key[1]);
  }
  return keys;
}

test("factory.yml passes only inputs the action declares", () => {
  const inputs = declared();
  assert.deepEqual(
    passed().filter((name) => !inputs.has(name)),
    [],
    "keep a dropped input declared in action.yml until factory.yml stops passing it",
  );
});

test("factory.yml passes every input the action requires", () => {
  const given = new Set(passed());
  const missing = [...declared()]
    .filter(([name, required]) => required && !given.has(name))
    .map(([name]) => name);
  assert.deepEqual(missing, [], "give a new input a default in action.yml, so factory.yml needn't pass it");
});
