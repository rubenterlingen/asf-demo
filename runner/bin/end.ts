// After the run, from the action's post step: also after a failure or cancellation.
// It creates its own token, because the run's may have expired by now.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { logArtifact, uploadLog } from "../../lib/artifacts.ts";
import {
  connectAsf,
  connectFactoryTracker,
  connectFromEnv,
  readRun,
  required,
  routeRetryDelays,
  stepFiles,
} from "../../lib/env.ts";
import { end, runName, type Result } from "../../lib/base.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { redisFromEnv } from "../../lib/lock.ts";

const run = readRun();
const { checkout, stateFile, resultFile, logFile, toolsFailed } = stepFiles();
// A write the tool server refused for a secret fails the run, whatever the agent said after.
const failedWrite = existsSync(toolsFailed) ? readFileSync(toolsFailed, "utf8").trim() : undefined;
if (failedWrite) console.error(`The run failed: ${failedWrite}`);
const errors: unknown[] = [];

try {
  if (!(await uploadLog(logFile, logArtifact(runName(run))))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

try {
  const { gh, token, login } = await connectFromEnv(run);
  // GITHUB_TOKEN: it reads asf-demo's runs, and the runs it starts with workflow_dispatch still run.
  const asf = connectAsf();
  const trackers = connectTrackers(gh);
  errors.push(
    ...(await end(run, {
      gh,
      trackers,
      // Only End files in it: the retro's agent gets no token for it.
      factory: () => connectFactoryTracker(asf.repo, { issues: "write" }),
      asf,
      router: { target: gh, trackers, asf, ref: required("GITHUB_REF"), appLogin: login },
      redis: redisFromEnv(),
      routeRetryDelaysMs: routeRetryDelays(),
      appLogin: login,
      stateFile,
      result: failedWrite
        ? "failed"
        : existsSync(resultFile)
          ? (readFileSync(resultFile, "utf8") as Result)
          : undefined,
      // The full token pushes what the agent committed.
      workspace: { checkout, serverUrl: required("GITHUB_SERVER_URL"), token, home: homedir() },
    })),
  );
  await gh.revokeToken();
} catch (error) {
  errors.push(error);
}

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
