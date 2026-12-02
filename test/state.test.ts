// The run's state file: a reader, as a test polling it is, never sees it half written.
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeState, type RunState } from "../lib/state.ts";

test("writeState replaces the file whole: a read between two writes always parses, and no temp file stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-"));
  try {
    const file = join(dir, "state.json");
    const state = { filler: "x".repeat(200_000) } as unknown as RunState;
    await writeState(file, state);
    const flag = { writing: true };
    const writes = (async () => {
      for (let i = 0; i < 200; i++) await writeState(file, state);
      flag.writing = false;
    })();
    while (flag.writing) {
      assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")));
      await new Promise((done) => setImmediate(done));
    }
    await writes;
    assert.deepEqual(await readdir(dir), ["state.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
