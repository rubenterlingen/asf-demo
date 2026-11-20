# Tasks

As of `asf-demo@c3d1e1c` (2026-11-20), prompts in `runner/tasks/<task>/prompt.md`:

- implement (#4): work, not interruptible, 5 iterations, 30 min. With `planned` builds as written, else checks readiness; reads its open PR's unanswered human input (PR #25).
- comment response (#5, #23): respond group, interruptible, 3 iterations, 15 min. Sorts input; hands off by label. See [decision-pr-comment-kinds](decision-pr-comment-kinds.md), [decision-labels-and-handoff](decision-labels-and-handoff.md).
- plan (#11): work, interruptible, 3 iterations, 20 min; grills in comments, then writes the Plan section and swaps `agent:plan` for `planned`.
- smoke: hand-run end-to-end check, also on `agent:smoke`.
