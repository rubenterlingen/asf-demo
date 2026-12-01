// The routing step, before the run waits for its subject: whether the event starts a run at all,
// and on which subject, for the run's concurrency group. Begin routes again once the run's turn
// comes, as the subject may have changed meanwhile.
import { appendFileSync } from "node:fs";
import { actionsActiveRun, connectFromEnv, connectRuns, readEvent, readRun } from "../../lib/env.ts";
import { route } from "../../lib/router.ts";
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { connectTrackers } from "../../lib/trackers.ts";

const run = readRun();
const { gh, login } = await connectFromEnv(run);
const event = readEvent(run, login);
try {
  const routed = event
    ? await route(event, {
        gh,
        trackers: connectTrackers(gh),
        appLogin: login,
        activeRun: (subject) => actionsActiveRun(connectRuns())(subject),
      })
    : { line: `Ignored: ${process.env.GITHUB_EVENT_NAME ?? "the event"} isn't about a ticket or PR.` };
  console.log(routed.line);
  const outputs = {
    repo: repoPath(run.subject.repo),
    number: run.subject.key,
    task: routed.step?.task ?? "",
    // The subject the run works on, as its run job's name carries it (lib/env.ts actionsActiveRun).
    subject: describeSubject(routed.step?.subject ?? run.subject),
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
