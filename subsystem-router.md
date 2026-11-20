# Router

As of `asf-demo@c3d1e1c` (2026-11-20): `.github/workflows/dispatch.yml` → `runner/bin/route.ts` → `lib/router.ts`. Built in asf-demo PR #19 (#3).

- Routing table `lib/routes.ts` (event → task, first match); task table `lib/tasks.ts` (interruptible, group). Workflows repeat both in `concurrency`; a router test checks they match.
- Starts tasks with `workflow_dispatch` at its own ref; work vs respond groups; a human's work run cancels comment response, an App-started one doesn't (hand-off).
- A run counts as running unless it began and isn't `current` (until PR #30 via the run link, after via marker `started`).
- `input-pending` skips the running check (the sender is still finishing).
- Chain guard: 3 runs of a task without human input → `needs-human`; `needs-human` blocks only the App's events.
- `rejection()` and `acknowledge()` are shared with the receiver (PR #26); the router no longer adds 👀 itself. See [subsystem-receiver](subsystem-receiver.md).
