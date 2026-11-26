// Before the agent runs: the workspace, the state the later steps need, and the task's own preparation.
import { homedir } from "node:os";
import {
  ASF_ROOT,
  connectAsf,
  connectFromEnv,
  exportSecret,
  mintToken,
  readRun,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { begin } from "../../lib/base.ts";
import { prepareRun } from "../../lib/prepare.ts";
import { runSetup, skipSetup } from "../../lib/setup.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { agentTokenOf, runsSetup } from "../../lib/tasks.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const { checkout, stateFile, inputs, logFile } = stepFiles();
// Begin and End work with the App's full token; the agent gets its task's own, for its gh calls
// and, through prepare(), for git.
const { gh, token, login } = await connectFromEnv(run);
const agentToken = await mintToken(repoPath(run.subject.repo), agentTokenOf(run.task));
await exportSecret("GH_TOKEN", agentToken);

const trackers = connectTrackers(gh);
const tracker = trackers.of(run.subject);
const view = await tracker.read(run.subject);
const { branch } = await prepare({
  task: run.task,
  subject: run.subject,
  kind: view.kind,
  headRef: view.headRef,
  serverUrl: required("GITHUB_SERVER_URL"),
  token,
  agentToken,
  app: { login, id: await gh.userId(login) },
  checkout,
  home: homedir(),
  asfRoot: ASF_ROOT,
});
const asf = connectAsf();
await begin(run, tracker, view, stateFile, asf, branch);
await prepareRun(run, { gh, trackers, asf, dir: inputs, view }, stateFile);
// Last, once the state is written: a setup that fails ends the run, and its end replies.
if (runsSetup(run.task)) await runSetup(checkout, logFile, process.env);
else await skipSetup(run.task, logFile);
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
