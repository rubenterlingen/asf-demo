// Intake, factory.yml's first job, outside the queue's concurrency group (lib/intake.ts): a
// trigger that may start work gets a pending mark in its queue, and its output `run` says whether
// the run job follows. Node's own modules only: no install, no checkout of the target repo.
import { appendFileSync } from "node:fs";
import { connectFromEnv, readRun, readTrigger, required } from "../../lib/env.ts";
import { intake } from "../../lib/intake.ts";
import { refMarks } from "../../lib/pending.ts";
import { runName } from "../../lib/state.ts";
import { connectTrackers } from "../../lib/trackers.ts";

const run = readRun();
const { gh, login } = await connectFromEnv(run);
try {
  // A trigger came with the run: a dispatch's, or the webhook event's. The factory's own dispatches have none.
  const given = Boolean(process.env.FACTORY_TRIGGER) || process.env.GITHUB_EVENT_NAME !== "workflow_dispatch";
  const trigger = given ? readTrigger(run, login) : undefined;
  const taken =
    given && !trigger
      ? {
          line: `Ignored: ${process.env.GITHUB_EVENT_NAME ?? "the trigger"} isn't about a ticket or PR.`,
          run: false,
        }
      : await intake(trigger, {
          trackers: connectTrackers(gh),
          appLogin: login,
          marks: refMarks(gh, run.subject.repo, runName(run)),
          queue: required("FACTORY_QUEUE"),
        });
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `run=${String(taken.run)}\n`);
  if ("failed" in taken && taken.failed !== undefined) {
    // The run job still follows (factory.yml), with the trigger as its input.
    console.error(`::error::${taken.line}`);
    console.error(taken.failed);
    process.exitCode = 1;
  } else console.log(taken.line);
} finally {
  await gh.revokeToken();
}
