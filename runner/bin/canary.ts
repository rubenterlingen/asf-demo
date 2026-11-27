// The canary, from .github/workflows/canary.yml: adds agent:smoke to asf-demo#44, checks what the
// factory does there (lib/canary.ts), and writes the timings and checks to the job's summary.
import { appendFile } from "node:fs/promises";
import { canary, CANARY_TICKET, passed, summary } from "../../lib/canary.ts";
import { apiUrl, pollMs, required } from "../../lib/env.ts";
import { connectAsApp } from "../../lib/github.ts";
import { redisFromEnv } from "../../lib/lock.ts";
import { parseRepo } from "../../lib/subject.ts";

// The canary's ticket is in asf-demo, where the workflow runs.
const subject = { repo: parseRepo(required("GITHUB_REPOSITORY")), number: CANARY_TICKET };

// The App labels the ticket, so GitHub signs the webhook itself; its token only needs issues.
const { gh, login } = await connectAsApp({
  apiUrl: apiUrl(),
  clientId: required("ASF_APP_CLIENT_ID"),
  privateKey: required("ASF_APP_PRIVATE_KEY"),
  repo: subject.repo,
  permissions: { issues: "write" },
});

// A cancelled job signals the step: the canary stops waiting and tidies the ticket.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stop.abort();
  });
}

const report = await canary({
  gh,
  appLogin: login,
  // The smoke run's log, which its end writes on the sandbox route.
  redis: redisFromEnv(),
  subject,
  pollMs: pollMs("ASF_CANARY_POLL_MS"),
  signal: stop.signal,
});
await gh.revokeToken().catch((error: unknown) => report.errors.push(error));

const text = summary(report, subject);
console.log(text);
const file = process.env.GITHUB_STEP_SUMMARY;
if (file) await appendFile(file, text);
for (const error of report.errors) console.error(error);
process.exitCode = passed(report) ? 0 : 1;
