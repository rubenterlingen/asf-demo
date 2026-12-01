// After the run, from the action's post step: also after a failure or cancellation. It uploads
// the run's log, then ends the run (lib/base.ts endRun): the next try, the stop for a human, or
// the runs a hand-off starts on other subjects. It creates its own token, as the run's may have
// expired by now.
import { agentUserFrom, stopAgentUser } from "../../lib/agent-user.ts";
import { logArtifact, uploadLog } from "../../lib/artifacts.ts";
import { endRun, runName } from "../../lib/base.ts";
import { actionsHost, connectFromEnv, readRun, stepFiles } from "../../lib/env.ts";
import { connectTrackers } from "../../lib/trackers.ts";

const run = readRun();
const { stateFile, logFile } = stepFiles();
const errors: unknown[] = [];

// Whatever the agent's own user still runs, after a cancelled job too, ends before the run does.
const agentUser = agentUserFrom(process.env);
if (agentUser) await stopAgentUser(agentUser).catch((error: unknown) => errors.push(error));

try {
  if (!(await uploadLog(logFile, logArtifact(runName(run))))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

try {
  const { gh, login } = await connectFromEnv(run);
  const trackers = connectTrackers(gh);
  errors.push(...(await endRun({ gh, trackers, appLogin: login, stateFile }, run, actionsHost())));
  await gh.revokeToken();
} catch (error) {
  errors.push(error);
}

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
