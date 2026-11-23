// Reading a run log: the lines that show the agent was denied a permission.
import assert from "node:assert/strict";
import { test } from "node:test";
import { permissionDenials } from "../lib/run-log.ts";

test("a run log's permission denials are its lines that say the agent was refused, without their time", () => {
  // From a retro on Copilot CLI that couldn't read its inputs.
  const log = [
    "2026-11-23T16:08:27.322Z Agent started",
    "2026-11-23T16:08:34.157Z Bash(cat ~/.claude/skills/retro/SKILL.md; ls -R /home/runner/work/_temp/inputs)",
    "2026-11-23T16:08:40.979Z I couldn't do this retro, and I changed nothing.",
    "2026-11-23T16:08:40.979Z The runtime denied every read of `/home/runner/work/_temp/inputs`.",
    "2026-11-23T16:08:40.979Z It said no interactive approval was available.",
    "2026-11-23T16:08:41.000Z Permission denied because no interactive user response was available",
    "2026-11-23T16:08:41.100Z Claude requested permissions to read from /etc/x, but you haven't granted it yet.",
    "2026-11-23T16:08:40.979Z <promise>COMPLETE</promise>",
  ].join("\n");

  assert.deepEqual(permissionDenials(log), [
    "The runtime denied every read of `/home/runner/work/_temp/inputs`.",
    "It said no interactive approval was available.",
    "Permission denied because no interactive user response was available",
    "Claude requested permissions to read from /etc/x, but you haven't granted it yet.",
  ]);
});

test("a run log of work the agent was allowed to do has no permission denials", () => {
  const log = [
    "2026-11-23T16:08:27.322Z Agent started",
    "2026-11-23T16:08:34.157Z Bash(cat ~/.claude/skills/retro/SKILL.md)",
    "2026-11-23T16:08:35.000Z gh start api repos/o/r/issues/7",
    "2026-11-23T16:08:36.000Z I filed #8, about the permissions the review needs.",
    "2026-11-23T16:08:40.979Z <promise>COMPLETE</promise>",
  ].join("\n");

  assert.deepEqual(permissionDenials(log), []);
});
