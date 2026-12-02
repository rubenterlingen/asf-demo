// The routing step, the run job's first: whether the state of the subjects in the trigger's queue
// asks for work at all, before the job sets up the agents' users, installs their CLI and mints their
// token. Its outputs name the run's subject, the one whose state asked for the work, which may be
// another than the trigger's, and the first task, empty for none, which ends the job at once. A run
// that waited in another queue than its subject's starts a run in that one, on the same trigger,
// and still does the work of the queue it waited in. Begin routes again, with the same queue, once
// the heavy steps are done, as the subject may have changed meanwhile.
import { appendFileSync } from "node:fs";
import { actionsHost, connectFromEnv, readRun, readTrigger } from "../../lib/env.ts";
import { route, type Routed } from "../../lib/router.ts";
import { triggerJson } from "../../lib/trigger.ts";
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
  // The run in the right queue starts on the same trigger: it checks it, and who caused it, again.
  if (routed.requeue && trigger)
    await actionsHost().startRun(run.subject, run.try, routed.requeue, triggerJson(trigger));
  const subject = routed.subject ?? run.subject;
  const outputs = {
    repo: repoPath(subject.repo),
    number: subject.key,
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
