// Before the agent runs: the workspace, and the state the later steps need.
import { homedir } from "node:os";
import {
  apiUrl,
  ASF_ROOT,
  connectAsf,
  connectFromEnv,
  exportSecret,
  readRun,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { begin } from "../../lib/base.ts";
import { connectAsApp } from "../../lib/github.ts";
import { gatherInputs } from "../../lib/retro-inputs.ts";
import { parseRepo } from "../../lib/subject.ts";
import { describeSubject } from "../../lib/subject.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const { checkout, stateFile, retroInputs } = stepFiles();
const { gh, token, login } = await connectFromEnv(run);
// The agent's own gh calls use this token; git uses the credentials prepare() sets.
await exportSecret("GH_TOKEN", token);

const view = await gh.readSubject(run.subject);
const { branch } = await prepare({
  task: run.task,
  subject: run.subject,
  kind: view.kind,
  headRef: view.headRef,
  serverUrl: required("GITHUB_SERVER_URL"),
  token,
  app: { login, id: await gh.userId(login) },
  checkout,
  home: homedir(),
  asfRoot: ASF_ROOT,
});
const asf = connectAsf();
await begin(run, gh, view, stateFile, asf);
if (run.task === "retro") {
  await gatherInputs(gh, asf, run.subject, retroInputs);
  // The agent files the retro issues in asf-demo with this token, which can do nothing else there.
  const issues = await connectAsApp({
    apiUrl: apiUrl(),
    clientId: required("ASF_APP_CLIENT_ID"),
    privateKey: required("ASF_APP_PRIVATE_KEY"),
    repo: parseRepo(asf.repo),
    permissions: { issues: "write" },
  });
  await exportSecret("ASF_ISSUES_TOKEN", issues.token);
}
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
