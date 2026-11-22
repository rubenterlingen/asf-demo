// The canary, from .github/workflows/canary.yml: adds agent:smoke to asf-demo#44, checks what the
// factory does there (lib/canary.ts), and writes the timings and checks to the job's summary.
import { appendFile } from "node:fs/promises";
import { canary, CANARY_SUBJECT, passed, summary } from "../../lib/canary.ts";
import { apiUrl, connectAsf, required } from "../../lib/env.ts";
import { connectAsApp } from "../../lib/github.ts";

// The App labels #44, so GitHub signs the webhook itself; its token only needs issues.
const { gh, login } = await connectAsApp({
  apiUrl: apiUrl(),
  clientId: required("ASF_APP_CLIENT_ID"),
  privateKey: required("ASF_APP_PRIVATE_KEY"),
  repo: CANARY_SUBJECT.repo,
  permissions: { issues: "write" },
});

// A cancelled job signals the step: the canary stops waiting and takes the label off.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    stop.abort();
  });

const report = await canary({
  gh,
  appLogin: login,
  // GITHUB_TOKEN, with actions: read: the smoke run and its log.
  asf: connectAsf(),
  pollMs: Number(process.env.ASF_CANARY_POLL_MS) || undefined,
  signal: stop.signal,
});
await gh.revokeToken().catch((error: unknown) => report.errors.push(error));

const text = summary(report);
console.log(text);
const file = process.env.GITHUB_STEP_SUMMARY;
if (file) await appendFile(file, text);
for (const error of report.errors) console.error(error);
process.exitCode = passed(report) ? 0 : 1;
