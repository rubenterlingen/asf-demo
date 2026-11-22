// After the run, from the action's post step: also after a failure or cancellation.
// It creates its own token, because the run's may have expired by now.
import { existsSync, readFileSync } from "node:fs";
import { logArtifact, uploadLog } from "../../lib/artifacts.ts";
import { connectAsf, connectFromEnv, readRun, required, stepFiles } from "../../lib/env.ts";
import { end, runName, type Result } from "../../lib/base.ts";
import { parseEvent } from "../../lib/event.ts";
import { redisFromEnv } from "../../lib/lock.ts";
import { routeLocked } from "../../lib/router.ts";

const run = readRun();
const { stateFile, resultFile, logFile } = stepFiles();
const errors: unknown[] = [];

try {
  if (!(await uploadLog(logFile, logArtifact(runName(run))))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

try {
  const { gh, login } = await connectFromEnv(run);
  // GITHUB_TOKEN: it reads asf-demo's runs, and the runs it starts with workflow_dispatch still run.
  const asf = connectAsf();
  const router = { target: gh, asf, ref: required("GITHUB_REF"), appLogin: login };
  errors.push(
    ...(await end(run, {
      gh,
      asf,
      // Its own input-pending and retry, routed here as the receiver routes GitHub's events.
      route: async (payload) => {
        const { line, started } = await routeLocked(
          parseEvent(JSON.stringify(payload)),
          router,
          redisFromEnv(),
        );
        console.log(line);
        return started;
      },
      appLogin: login,
      stateFile,
      result: existsSync(resultFile) ? (readFileSync(resultFile, "utf8") as Result) : undefined,
    })),
  );
  await gh.revokeToken();
} catch (error) {
  errors.push(error);
}

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
