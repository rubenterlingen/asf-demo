# GitHub traps

Learned on 2026-11-20:
- No event (webhook or Actions) for reactions: a 👍 can't trigger anything.
- A concurrency group keeps one pending run; a third event cancels the pending one.
- `workflow_dispatch` needs the workflow file on the default branch (stub it on `main` first).
- Re-adding a label is the only way to send `labeled` again.
- In a composite action, `exec node …` or a cancelled job signals bash, not node.
- Sandcastle `noSandbox()` ignores the abort signal; `run.ts` exits after 2 s.
- A `GITHUB_TOKEN` `repository_dispatch`/`workflow_dispatch` does start workflows.
- Apps can't be @-mentioned usefully (no autocomplete, no notification).
- GraphQL `editor` on a comment is its last editor (used for the Agree box).
- The run that sends `input-pending` is still in progress during its post step.

## Daily check 2026-12-02 (17:18 UTC)

- **Copilot `auto` + an effort fails at once.** `Model "auto" does not support reasoning effort configuration (requested: "medium")`. It hit every plan and retro between `dc2e140` (Ruben's `factory.yml` edit dropping `copilot-model`) and #159's merge, 15:41–15:55: #159, #160, #161 each burned 3 tries. #159 now gives Copilot explicit models; a Copilot run with no model and an effort set must never ship again.
- **Implement still times out on wide changes.** #134 timed out at 27 min (14:56) and again on try 2 (15:22), with 45 min after #154. Now `needs-human`.
- **Empty bundle = failure.** Run 46910558201 (#159, a review comment): `bundle create` refused an empty bundle ("Refusing to create empty bundle") when the agent's checkout already had the pushed branch, and the dispatch that followed got 422 "No ref found for: refs/pull/159/merge".
- **Flaky test:** "beside implement, a plan answers a person's new entries on the ticket and its PR…" failed CI on main `1827d50` and on #167's PR, then passed on `dff9233` and `bd0a7c4`.

## Daily check 2026-12-03 (17:18 UTC)

- **Actions stopped by billing.** Since 2026-12-02 17:38 UTC jobs are not started: "recent account payments have failed or your spending limit needs to be increased". Hit #160's try 3 and the 30-minute sweep (2026-12-03 09:53); only 8 runs in 24 h. The run's logs read back as `BlobNotFound`, as the job never ran: read the check run's annotations instead (`check-runs/{job_id}/annotations`).
- #160 (slow tests) ended `needs-human` after 3 implement tries; #134 likewise. Both are wide test changes.

## Daily check 2026-12-04 (17:17 UTC)

- Billing block still on: the sweep failed at 07:04 and 16:17 with the same "payments have failed or spending limit" notice; only 2 runs in 24 h. Nothing else changed since 2026-12-03.

### Daily check 2026-12-05

- Billing block worked around at ~14:30 UTC by making asf-demo and todo-demo public; every run since is green (6 intakes for #176–#181, #182's factory and CI). The 7 failures (sweeps, #175's CI and factory) were all before that, from the billing notice.
- No scheduled sweep ran after 14:02 UTC; check whether the `*/30` schedule picks up again on the public repo.
- todo-demo ticket 0 produced PR #3 (the base app).
- Draft asf-demo#149 (stop posting thinking/building comments) overlaps #177.

### Daily check 2026-12-06

- No failures in 24 h. The sweep runs again on both public repos, but GitHub throttles the `*/30` schedule: 3 runs a day each, not 48.
- todo-demo #1 (setup) and #3 (base app, ticket 0) merged. No runs for tickets 1–3 yet, the day before the demo.
- asf-demo PRs and `needs-human` unchanged from 2026-12-05.

2026-12-07 (wiki lint): the 2026-12-06 line "no runs for tickets 1–3" is overtaken. Ruben ran other tickets on todo-demo instead of `docs/demo.md`'s 1–3: mobile friendly (#4, #6 closed), hide completed (#8 closed), dark mode (#5 open), a phone theme-colour bug (#7 open) with a test ticket (#9) and a retro (#10).

### Daily check 2026-12-07 (demo day)

- asf-demo: the scheduled Live test failed at 16:55 UTC: "FACTORY_TESTER_TOKEN is not set." (run 47872495426). Not a code failure: the secret is missing or not reaching the job.
- todo-demo: 33 green runs. 2 failures on #13 (10:47 UTC) after the ticket was deleted (the API answers 410); the run's log blob couldn't be read ("Egress is over the account limit"). 8 cancelled runs on #4, #6, #7, #12, #17: runs replaced in their queue, not errors.
- Factory PRs on todo-demo waiting: #18 (search/filter), retros #16 and #10.

### Daily check 2026-12-08

- Quiet: 4 runs in 24 h (2 on asf-demo, 2 on todo-demo), all green, all sweeps. No scheduled Live test ran, so the missing `FACTORY_TESTER_TOKEN` of 2026-12-07 is unconfirmed either way.
- PRs and `needs-human` unchanged from 2026-12-07.

### Daily check 2026-12-09

- Quiet again: 4 sweeps in 24 h (2 per repo), all green. PRs and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-10

- Quiet: 4 sweeps, all green; PRs and `needs-human` unchanged since 2026-12-07. The first reads got 503 "Couldn't read or renew your saved GitHub sign-in" from the session proxy; a retry right after worked.

### Daily check 2026-12-11

- Quiet: 2 sweeps (1 per repo), green. PRs and `needs-human` unchanged since 2026-12-07; no factory task has run since then.

### Daily check 2026-12-12

- Quiet: 4 sweeps, green. PRs and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-13

- Quiet: 2 sweeps, green. PRs and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-14

- Quiet: 4 sweeps, green. PRs and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-15

- The weekly Live test failed again (2026-12-14 22:29 UTC, run 49409058197): "FACTORY_TESTER_TOKEN is not set." Same as 2026-12-07; the secret is still missing in asf-demo. Otherwise 2 sweeps, green; PRs and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-16
- Last 24 h: asf-demo 2 sweeps green, todo-demo 2 sweeps green, portfolio no runs. No failures.
- PRs waiting and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-17
- Last 24 h: asf-demo 4 sweeps green, todo-demo 4 sweeps green, portfolio no runs. No failures.
- PRs waiting and `needs-human` unchanged since 2026-12-07.

### Daily check 2026-12-18
- Last 24 h: asf-demo 4 sweeps green; portfolio no runs. todo-demo 4 sweeps green, plus Ruben's comment on #17 at 10:17 UTC ("I want the search box at the top"): the comment response ran green and asked a grilling question back (where at the top). 5 runs skipped right after it, which is the factory's own events being dropped, not failures. No failures.
- PRs waiting and `needs-human` unchanged since 2026-12-07; todo-demo #17 now waits on Ruben's answer.

### Daily check 2026-12-19
- Last 24 h: asf-demo 5 sweeps green, todo-demo 5 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, and todo-demo #17 still waits on Ruben's answer (factory's question of 2026-12-18 10:18 UTC).

### Daily check 2026-12-20
- Last 24 h: asf-demo 6 sweeps green, todo-demo 5 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, and todo-demo #17 still waits on Ruben's answer.
- The session got a fresh container today: `/home/user/asf-wiki` was gone and was re-added with `git worktree add /home/user/asf-wiki -B chief-of-staff origin/chief-of-staff` from the asf-demo checkout.

### Daily check 2026-12-21
- Last 24 h: asf-demo 4 sweeps green; the weekly Live test failed again (2026-12-21 12:55 UTC, run 50805256055): "FACTORY_TESTER_TOKEN is not set." (now Monday midday, not Monday 22:29 as before). todo-demo 5 sweeps green; portfolio no runs.
- Unchanged: PRs waiting, `needs-human`, todo-demo #17 waits on Ruben's answer.

### Daily check 2026-12-22
- Last 24 h: asf-demo 4 sweeps green, todo-demo 3 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, todo-demo #17 waits on Ruben's answer.

### Daily check 2026-12-23
- Last 24 h: asf-demo 4 sweeps green, todo-demo 4 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, todo-demo #17 waits on Ruben's answer.

### Daily check 2026-12-24
- Last 24 h: asf-demo 4 sweeps green, todo-demo 4 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, todo-demo #17 waits on Ruben's answer.

### Daily check 2026-12-25
- Last 24 h: asf-demo 4 sweeps green, todo-demo 4 sweeps green, portfolio no runs. No failures.
- Unchanged: PRs waiting, `needs-human`, todo-demo #17 waits on Ruben's answer.
