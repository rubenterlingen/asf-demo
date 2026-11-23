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
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { agentTokenOf } from "../../lib/tasks.ts";
import { trustedRepoIds, trustOf } from "../../lib/trust.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const { checkout, stateFile, inputs } = stepFiles();
// Begin and End work with the App's full token; the agent gets its task's own, for its gh calls
// and, through prepare(), for git.
const { gh, token, login } = await connectFromEnv(run);
const agentToken = await mintToken(repoPath(run.subject.repo), agentTokenOf(run.task));
await exportSecret("GH_TOKEN", agentToken);

const view = await gh.readSubject(run.subject);
const { trusted, line } = trustOf(view.repo, trustedRepoIds());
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
  trusted,
});
const asf = connectAsf();
await begin(run, gh, view, stateFile, asf, { branch, trusted });
await prepareRun(run, { gh, asf, dir: inputs }, stateFile);
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
console.log(line);
