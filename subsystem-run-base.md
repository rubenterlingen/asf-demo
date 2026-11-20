# Run base

As of `asf-demo@c3d1e1c` (2026-11-20): `runner/action` runs `runner/bin/begin.ts`, `runner/run.ts` (Sandcastle, `noSandbox`) and `runner/bin/end.ts` as a post step. Logic in `lib/status.ts`, `lib/marker.ts`, `lib/workspace.ts`, `lib/agent.ts`.

- The status comment's hidden marker holds `input`, `handled`, `current`, `runs` (+ `started` from PR #30). Only the base writes it; the router never changes it.
- `{{CHANGES}}`: human input new, edited or deleted since the last successful run (asf-demo PR #19).
- Human input includes a human's tick in the App's 👍 Agree box (PR #22). See [decision-agree-box](decision-agree-box.md).
- `end()` removes `agent:working`/`agent:input-pending` and dispatches `input-pending` to the router.
- Origin: asf-demo#2, PR #14. Related: [subsystem-router](subsystem-router.md), [decision-status-comment](decision-status-comment.md).
