# Tasks

As of `asf-demo@c3d1e1c` (2026-11-20), prompts in `runner/tasks/<task>/prompt.md`:

- implement (#4): work, not interruptible, 5 iterations, 30 min. With `planned` builds as written, else checks readiness; reads its open PR's unanswered human input (PR #25).
- comment response (#5, #23): respond group, interruptible, 3 iterations, 15 min. Sorts input; hands off by label. See [decision-pr-comment-kinds](decision-pr-comment-kinds.md), [decision-labels-and-handoff](decision-labels-and-handoff.md).
- plan (#11): work, interruptible, 3 iterations, 20 min; grills in comments, then writes the Plan section and swaps `agent:plan` for `planned`.
- smoke: hand-run end-to-end check, also on `agent:smoke`.

## As of `asf-demo@fbd0196` (2026-11-23), supersedes the above
- implement: no readiness check (#38); its one reply is the PR line, "I opened #N." / "I updated #N." (#57).
- plan: on a go (judged by the model) hands off to implement; otherwise ends with "…Say go when you want me to build it." (#57).
- comment response answers review comments in their thread (#62).
- review (#37) and retro per closed PR (#38, #43) are tasks too; retro files retro tickets (`agent` + `retro`) in the target and, for factory proposals, in asf-demo.
- Effort comes from `ASF_EFFORT` (`low|medium|high`, default `medium`).
- In flight 2026-11-23: #54 (say gently when the ask already holds) and #55 (check facts in the files; pass only referenced prompt args).
