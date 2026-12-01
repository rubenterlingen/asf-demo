// The routing step, the run job's first: whether the subject's state asks for work at all, before
// the job sets up the agents' users, installs their CLI and mints their token. Its outputs name the
// subject, and the first task, empty for none, which ends the job at once. A run that waited in
// another queue than its subject's starts a run in that one instead. Begin routes again once the
// heavy steps are done, as the subject may have changed meanwhile.
import { appendFileSync } from "node:fs";
import { actionsHost, connectFromEnv, readRun, readTrigger } from "../../lib/env.ts";
import { route, type Routed } from "../../lib/router.ts";
import { repoPath } from "../../lib/subject.ts";
import { connectTrackers } from "../../lib/trackers.ts";

const run = readRun();
const { gh, login } = await connectFromEnv(run);
const trigger = readTrigger(run, login);
try {
  const queue = process.env.FACTORY_QUEUE;
  const routed: Routed = trigger
    ? await route(trigger, {
        gh,
        trackers: connectTrackers(gh),
        appLogin: login,
        ...(queue ? { queue } : {}),
      })
    : { line: `Ignored: ${process.env.GITHUB_EVENT_NAME ?? "the trigger"} isn't about a ticket or PR.` };
  console.log(routed.line);
  if (routed.requeue) await actionsHost().startRun(run.subject, run.try, routed.requeue);
  const outputs = {
    repo: repoPath(run.subject.repo),
    number: run.subject.key,
    task: routed.step?.task ?? "",
  };
  const file = process.env.GITHUB_OUTPUT;
  if (file)
    appendFileSync(
      file,
      Object.entries(outputs)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
} finally {
  await gh.revokeToken();
}
