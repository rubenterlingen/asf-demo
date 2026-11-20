// Steps 1–4 of the composite action: the workspace and the status comment, before the agent runs.
import { homedir } from "node:os";
import { ASF_ROOT, apiUrl, paths, readRun, required } from "../lib/env.ts";
import { connect } from "../lib/github.ts";
import { begin } from "../lib/status.ts";
import { prepare } from "../lib/workspace.ts";

const run = readRun();
const { checkout, stateFile } = paths();
const token = required("ASF_TOKEN");
const slug = required("ASF_APP_SLUG");
const gh = connect({ apiUrl: apiUrl(), token });

const view = await gh.readSubject(run.repo, run.number);
const { branch } = await prepare({
  repo: run.repo,
  number: run.number,
  kind: view.kind,
  headRef: view.headRef,
  serverUrl: required("GITHUB_SERVER_URL"),
  token,
  bot: { login: `${slug}[bot]`, id: await gh.botUserId(slug) },
  checkout,
  home: homedir(),
  asfRoot: ASF_ROOT,
});
await begin(run, gh, view, stateFile);
console.log(`${run.task} on ${run.repo}#${String(run.number)}, branch ${branch}.`);
