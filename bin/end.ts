// Step 6 of the composite action, run by its post step: also after a failure or cancellation.
import { existsSync, readFileSync } from "node:fs";
import { apiUrl, paths, readRun, required } from "../lib/env.ts";
import { uploadLog } from "../lib/artifacts.ts";
import { connect } from "../lib/github.ts";
import { end, type Result } from "../lib/status.ts";

const run = readRun();
const { stateFile, resultFile, logFile } = paths();
const slug = required("ASF_APP_SLUG");
const errors: unknown[] = [];

try {
  const name = `sandcastle-log-${run.runId}-${required("GITHUB_RUN_ATTEMPT")}`;
  if (!(await uploadLog(logFile, name))) console.log("No log to upload.");
} catch (error) {
  errors.push(error);
}

const dispatcher = connect({ apiUrl: apiUrl(), token: required("ASF_DISPATCH_TOKEN") });
const asfRepo = required("GITHUB_REPOSITORY");
errors.push(
  ...(await end(run, {
    gh: connect({ apiUrl: apiUrl(), token: required("ASF_TOKEN") }),
    // GITHUB_TOKEN is enough: a repository_dispatch it sends still starts workflows.
    dispatch: (payload) => dispatcher.dispatch(asfRepo, "asf", payload),
    botLogin: `${slug}[bot]`,
    stateFile,
    result: existsSync(resultFile) ? (readFileSync(resultFile, "utf8") as Result) : undefined,
  })),
);

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
