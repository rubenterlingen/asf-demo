# Open threads

What's in flight or waiting, as of 2026-11-23 10:00 UTC. History up to today: [open-threads-archive](open-threads-archive.md). Add new entries dated, newest last; move closed ones to the archive.

## In flight
- asf-demo#68 (timing log, no closing summary, plan's writes in one call): building in a subagent with /implement + writing-for-agents. After merge: measure one real run with the new log, add it to [timings](timings.md).
- asf-demo#69 (thread in the prompt): waits for #68 and its measured run; Ruben wants a /grill-with-docs on it once #68 is done.

## Waiting on Ruben
- Live test's first real run: create `asf-tester` (Triage on asf-demo), classic PAT `public_repo`, Actions secret `ASF_TESTER_TOKEN`; then I start `live-test.yml`. See [decision-live-test](decision-live-test.md).
- portfolio PR #97, PR #99, portfolio#87 (old `needs-human`).

## Later
- asf-demo#45 guardrails (branch protection, narrower agent token).
- asf-demo#10 weekly retro. Note: the retro missed the triple answer on #48.
- asf-demo#33 own queue (replace the router), #36 retry retro.

## Schedules
- Daily ASF check 18:17 Europe/Amsterdam (`trig_014oZyDm5YgrpU2rdRBjrEdm`, report only); weekly wiki lint Monday 08:43 (`trig_01DpXWk2SKM2rnkmUMVL5PUd`).
