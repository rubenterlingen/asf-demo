# Router

As of `asf-demo@c3d1e1c` (2026-11-20): `.github/workflows/dispatch.yml` → `runner/bin/route.ts` → `lib/router.ts`. Built in asf-demo PR #19 (#3).

- Routing table `lib/routes.ts` (event → task, first match); task table `lib/tasks.ts` (interruptible, group). Workflows repeat both in `concurrency`; a router test checks they match.
- Starts tasks with `workflow_dispatch` at its own ref; work vs respond groups; a human's work run cancels comment response, an App-started one doesn't (hand-off).
- A run counts as running unless it began and isn't `current` (until PR #30 via the run link, after via marker `started`).
- `input-pending` skips the running check (the sender is still finishing).
- Chain guard: 3 runs of a task without human input → `needs-human`; `needs-human` blocks only the App's events.
- `rejection()` and `acknowledge()` are shared with the receiver (PR #26); the router no longer adds 👀 itself. See [subsystem-receiver](subsystem-receiver.md).

## As of `asf-demo@fbd0196` (2026-11-23), supersedes the above
- `dispatch.yml` is deleted (#41). The receiver routes in process inside `after()` under a per-subject Upstash Redis lock; the end step routes `input-pending` and `retry`. See [subsystem-receiver](subsystem-receiver.md), [decision-speed-routing](decision-speed-routing.md).
- Runs at work = the runs list + claimed working comments (by id) + young unclaimed ones (#51). The router sets `agent:working` before a work task starts and clears it when stale.
- `needs-human` comes only from the chain guard (#38); smoke is exempt from the guard. An `agent` label added by the App starts no triage.
- No 👀 any more: the working comment is the acknowledgement.

## 2026-11-30
Planned changes in #119: the routing step runs inside the workflow; one `concurrency` group per subject replaces the Redis lock (Q181); in-run limits (one review-fix round, no repeated phase, 60-min cap) replace the chain guard (Q180, Q184). Not built yet.
