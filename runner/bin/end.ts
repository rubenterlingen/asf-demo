// After the run, from the action's post step: also after a failure or cancellation. It uploads
// the run's log, then ends the run (lib/run-end.ts endRun): the next try, the stop for a human, or
// the runs a hand-off starts on other subjects. It creates its own token, as the run's may have
// expired by now.
import { stopAgentUser } from "../../lib/agent-user.ts";
import { logArtifact, uploadLog } from "../../lib/artifacts.ts";
import { endRun } from "../../lib/run-end.ts";
import { cancelledByPerson } from "../../lib/runs.ts";
import { runName } from "../../lib/state.ts";
import {
  actionsHost,
  agentUser as agentUserOf,
  connectFromEnv,
  jobStarted,
  planUser,
  readRun,
  stepFiles,
} from "../../lib/env.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { existsSync, readFileSync } from "node:fs";

const run = readRun();
const { stateFile, logFile, cancelled, ranTasks } = stepFiles();
const errors: unknown[] = [];

// Whatever the agents' own users still run, after a cancelled job too, ends before the run does.
for (const user of [agentUserOf(), planUser()])
  if (user) await stopAgentUser(user).catch((error: unknown) => errors.push(error));

try {
  if (!(await uploadLog(logFile, logArtifact(runName(run))))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

try {
  const { gh, login } = await connectFromEnv(run);
  const trackers = connectTrackers(gh);
  // What the job recorded as it ran: whether its tasks started, and a cancel's signal and time,
  // which a person's cancel is only before the job's timeout (F5).
  const cancelAt = existsSync(cancelled)
    ? Number(readFileSync(cancelled, "utf8").trim().split(" ").at(-1)) || Date.now()
    : undefined;
  const job = {
    cancelled: cancelAt !== undefined && cancelledByPerson(cancelAt, jobStarted()),
    ranTasks: existsSync(ranTasks),
  };
  errors.push(
    ...(await endRun(
      { gh, trackers, appLogin: login, stateFile, markWriter: runName(run) },
      run,
      actionsHost(),
      job,
    )),
  );
  await gh.revokeToken();
} catch (error) {
  errors.push(error);
}

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
