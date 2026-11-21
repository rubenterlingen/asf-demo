// Before the agent runs: the workspace, and the state the later steps need.
import { homedir } from "node:os";
import {
  ASF_ROOT,
  connectAsf,
  connectFromEnv,
  exportSecret,
  readRun,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { begin } from "../../lib/base.ts";
import { describeSubject } from "../../lib/subject.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const { checkout, stateFile } = stepFiles();
const { gh, token, login } = await connectFromEnv(run);
// The agent's own gh calls use this token; git uses the credentials prepare() sets.
await exportSecret("GH_TOKEN", token);

const view = await gh.readSubject(run.subject);
const { branch } = await prepare({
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
await begin(run, gh, view, stateFile, connectAsf());
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
