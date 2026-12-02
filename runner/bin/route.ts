// The routing step, the run job's first: whether the state of the subjects in the trigger's queue,
// and the queue's pending marks (lib/pending.ts), ask for work at all, before the job sets up the
// agents' users, installs their CLI and mints their token. Its outputs name the run's subject, the
// one whose state asked for the work, which may be another than the trigger's, its try, which
// counts per subject, and the first task, empty for none, which ends the job at once. Spent marks
// go now; a mark, or the trigger, whose subject waits in another queue moves there, and a run
// starts there. Begin routes again, with the same queue, once the heavy steps are done, as the
// subject may have changed meanwhile.
import { appendFileSync } from "node:fs";
import { handMarksOn } from "../../lib/queue.ts";
import { runName } from "../../lib/state.ts";
import { actionsHost, connectFromEnv, readRun, readTrigger } from "../../lib/env.ts";
import { refMarks } from "../../lib/pending.ts";
import { route, type Routed } from "../../lib/router.ts";
import { triggerJson } from "../../lib/trigger.ts";
import { repoPath } from "../../lib/subject.ts";
import { connectTrackers } from "../../lib/trackers.ts";

const run = readRun();
const { gh, login } = await connectFromEnv(run);
const trigger = readTrigger(run, login);
try {
  const queue = process.env.FACTORY_QUEUE;
  const marks = queue ? refMarks(gh, run.subject.repo, runName(run)) : undefined;
  const pending = marks && queue ? await marks.list(queue) : undefined;
  const routed: Routed = trigger
    ? await route(trigger, {
        gh,
        trackers: connectTrackers(gh),
        appLogin: login,
        ...(queue ? { queue } : {}),
        ...(pending ? { pending } : {}),
      })
    : { line: `Ignored: ${process.env.GITHUB_EVENT_NAME ?? "the trigger"} isn't about a ticket or PR.` };
  console.log(routed.line);
  const host = actionsHost();
  if (marks) {
    // The trigger of a run in the wrong queue moves on as a mark there, as the marks do.
    const json = trigger ? triggerJson(trigger) : undefined;
    const requeued =
      routed.requeue && trigger
        ? { queue: routed.requeue, subject: trigger.subject, try: 1, ...(json ? { trigger: json } : {}) }
        : undefined;
    for (const error of await handMarksOn(marks, routed, host, requeued)) console.error(error);
  } else if (routed.requeue && trigger) {
    // The run in the right queue starts on the same trigger: it checks it, and who caused it, again.
    await host.startRun(run.subject, run.try, routed.requeue, triggerJson(trigger));
  }
  const subject = routed.subject ?? run.subject;
  // Tries count per subject: the marks' try, or the run's own on its own subject.
  const tries = routed.try ?? (subject.key === run.subject.key ? run.try : 1);
  const outputs = {
    repo: repoPath(subject.repo),
    number: subject.key,
    try: String(tries),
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
