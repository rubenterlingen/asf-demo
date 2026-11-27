// After the run, from the action's post step: also after a failure or cancellation.
// It creates its own token, because the run's may have expired by now.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { logArtifact, uploadLog } from "../../lib/artifacts.ts";
import { connectAsf, connectFromEnv, readRun, required, routeRetryDelays, stepFiles } from "../../lib/env.ts";
import { end, readState, runName, type Result } from "../../lib/base.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { redisFromEnv } from "../../lib/lock.ts";
import { toolSecrets } from "../../lib/tools/config.ts";
import { journalArtifact } from "../../lib/tools/journal.ts";
import { fileStore } from "../../lib/tools/store.ts";
import { pushBranch } from "../../lib/workspace.ts";
import { describeSubject } from "../../lib/subject.ts";

/** The secrets End holds beside the App's token, which no commit it pushes may hold. */
const endSecrets = (env: NodeJS.ProcessEnv): string[] =>
  ["ASF_APP_PRIVATE_KEY", "ASF_ACTIONS_TOKEN", "JIRA_API_TOKEN", "KV_REST_API_TOKEN"].map(
    (name) => env[name] ?? "",
  );

const run = readRun();
const { checkout, stateFile, resultFile, logFile, mcpConfig, toolsJournal, toolsFailed } = stepFiles();
const errors: unknown[] = [];

try {
  if (!(await uploadLog(logFile, logArtifact(runName(run))))) console.log("No log to upload.");
  // Its retry, handed the run's working comment, carries the run's writes on by this artifact.
  const state = await readState(stateFile);
  if (state?.workingCommentId !== undefined) {
    const comment = { id: state.workingCommentId, review: state.workingCommentThread !== undefined };
    await uploadLog(toolsJournal, journalArtifact(describeSubject(run.subject), run.task, comment));
  }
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
      asf,
      router: { target: gh, trackers, asf, ref: required("GITHUB_REF"), appLogin: login },
      redis: redisFromEnv(),
      routeRetryDelaysMs: routeRetryDelays(),
      appLogin: login,
      state: await readState(stateFile),
      result: existsSync(resultFile) ? (readFileSync(resultFile, "utf8") as Result) : undefined,
      // The full token pushes what the agent committed, unless the commits hold a secret.
      workspace: {
        serverUrl: required("GITHUB_SERVER_URL"),
        push: (branch) =>
          pushBranch({
            checkout,
            subject: run.subject,
            branch,
            serverUrl: required("GITHUB_SERVER_URL"),
            token,
            home: homedir(),
            secrets: [token, ...endSecrets(process.env), ...toolSecrets(mcpConfig)],
          }),
      },
      tools: fileStore({ runLog: logFile, journal: toolsJournal, failFile: toolsFailed }),
    })),
  );
  await gh.revokeToken();
} catch (error) {
  errors.push(error);
}

for (const error of errors) console.error(error);
process.exitCode = errors.length ? 1 : 0;
