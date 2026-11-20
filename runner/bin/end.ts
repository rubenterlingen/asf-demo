// After the run, from the action's post step: also after a failure or cancellation.
// It creates its own token, because the run's may have expired by now.
import { existsSync, readFileSync } from "node:fs";
import { uploadLog } from "../../lib/artifacts.ts";
import { apiUrl, connectFromEnv, readRun, required, stepFiles } from "../../lib/env.ts";
import { connect } from "../../lib/github.ts";
import { end, type Result } from "../../lib/status.ts";

const run = readRun();
const { stateFile, resultFile, logFile } = stepFiles();
const errors: unknown[] = [];

try {
  const name = `sandcastle-log-${run.runId}-${required("GITHUB_RUN_ATTEMPT")}`;
  if (!(await uploadLog(logFile, name))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

try {
  const { gh, login } = await connectFromEnv(run);
  const dispatcher = connect({ apiUrl: apiUrl(), token: required("ASF_DISPATCH_TOKEN") });
  const asfRepo = required("GITHUB_REPOSITORY");
  errors.push(
    ...(await end(run, {
      gh,
      // GITHUB_TOKEN is enough: a repository_dispatch it sends still starts workflows.
      dispatch: (payload) => dispatcher.dispatch(asfRepo, "asf", payload),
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
