// The live test, from .github/workflows/live-test.yml: the test account plays whole conversations
// with the factory on asf-demo (lib/live-test.ts), and the checks and the conversation's shape go
// to the job's summary.
import { appendFile } from "node:fs/promises";
import { passed } from "../../lib/checks.ts";
import { apiUrl, pollMs, required } from "../../lib/env.ts";
import { connect } from "../../lib/github.ts";
import { liveTest, summary } from "../../lib/live-test.ts";
import { parseRepo } from "../../lib/subject.ts";

const repo = parseRepo(required("GITHUB_REPOSITORY"));
// The test account's own token: it acts as a person with Triage, so its labels and comments start
// the factory as a person's do, and it reads with the same token.
const gh = connect({ apiUrl: apiUrl(), token: required("FACTORY_TESTER_TOKEN") });
// The job's GITHUB_TOKEN makes the label and deletes the branches, which Triage can't, and reads
// the runs' agent logs.
const workflow = connect({ apiUrl: apiUrl(), token: required("FACTORY_ACTIONS_TOKEN") });

// A cancelled job signals the step: the live test stops and closes what it opened.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stop.abort();
  });
}

const report = await liveTest({
  gh,
  workflow,
  login: await gh.viewerLogin(),
  repo,
  pollMs: pollMs("FACTORY_LIVE_TEST_POLL_MS"),
  signal: stop.signal,
});

const text = summary(report, repo);
console.log(text);
const file = process.env.GITHUB_STEP_SUMMARY;
if (file) await appendFile(file, text);
for (const error of report.errors) console.error(error);
process.exitCode = passed(report) ? 0 : 1;
