// The repo's committed symlinks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { test } from "node:test";

test("every symlink the repo commits has a relative target, which resolves on any machine", () => {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  const links = git("ls-files", "-s")
    .split("\n")
    .filter((line) => line.startsWith("120000"))
    .map((line) => ({ blob: line.split(/\s+/)[1], path: line.split("\t")[1] }));

  assert.ok(links.length > 0, "the repo commits `.claude/skills`, a symlink");
  for (const { blob, path } of links) {
    const target = git("cat-file", "blob", blob);
    assert.equal(isAbsolute(target), false, `${path} points at ${target}, a path of one machine`);
  }
});
