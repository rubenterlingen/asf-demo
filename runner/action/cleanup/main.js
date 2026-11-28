// The work happens in post.js, at the end of the job. As the job's first step, this records when
// the job started: the agent's time limit counts from it (runner/run.ts).
import { appendFileSync } from "node:fs";

if (process.env.GITHUB_ENV)
  appendFileSync(process.env.GITHUB_ENV, `FACTORY_JOB_STARTED=${String(Date.now())}\n`);
