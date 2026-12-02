# Tests run most jobs in process

The integration tests started each job's `begin.ts`, `run.ts` and `end.ts` as their own Node processes, and that start-up cost made the suite the slowest part of an implement run. We decided the entry points export a function the tests call in process, and only the tests that need a real process keep spawning one: the cancel and timeout tests on `run.ts`, the `uninstalled` tests, `agent-user.test.ts`, `live-test.test.ts`, and one end-to-end job as a smoke test. The fake agent, `sudo` and `git` stay processes, since `lib/` starts them as processes.

## Consequences

Jobs that run in process share one `process.env` and one module cache, so the harness has to set and restore each job's environment, and nothing in `lib/` may keep state between jobs that a fresh process would have reset.
