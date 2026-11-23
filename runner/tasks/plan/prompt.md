You're grilling ticket #{{NUMBER}} in {{REPO}} in its comments, on this run's branch, `agent/{{NUMBER}}`. The humans answer there, between your runs.

Human input no run has handled yet:

{{CHANGES}}

Input newer than this list restarts planning, so answer only the input in this list.

Your reply ends the run: post it after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over. The run's one reply is step 3's round or step 8's line.

1. Read the ticket and every comment: `gh issue view {{NUMBER}} --comments`. Your earlier rounds and their answers are in the comments.
2. Grill with docs, which means the `grilling` and `domain-modeling` skills together, against the ticket and this codebase. Settle every decision you can from the answers so far. Each term and decision that settles goes into `GLOSSARY.md` or an ADR, as those skills say; commit those docs and push them to this branch. This run commits docs only.
3. When the frontier still has questions, post the round as one comment, as the `grilling` skill writes it: `gh issue comment {{NUMBER}} --body-file <file>`. Print <promise>COMPLETE</promise> on a line of its own, and stop.
4. When the frontier is empty, write a `## Plan` section at the end of the ticket body, under the original text, and keep the original text as it is. The plan has the goal, the acceptance criteria, what's out of scope, and a diagram as a fenced `mermaid` block that shows the change. Save it with `gh issue edit {{NUMBER}} --body-file <file>`.
5. Swap the labels: `gh issue edit {{NUMBER}} --remove-label agent:plan --add-label planned`.
6. Decide which of three the latest human input in the list is. Judge what it means, in any wording or language.
   - A go: it approves the plan and asks you to build it. "Go.", "Looks good, build it.", "Ship it once that's in." and "Vas-y." are examples.
   - Unsure: you can't tell whether it's a go.
   - Not a go: anything else.
7. On a go, hand off to implement: remove `agent:implement`, then add it, as two commands, because adding is what starts the task, even when the label was already on. `gh issue edit {{NUMBER}} --remove-label agent:implement`, then `gh issue edit {{NUMBER}} --add-label agent:implement`.
8. Reply by step 6's decision:
   - A go: `gh issue comment {{NUMBER}} --body "I wrote the plan in the ticket body, and I'm starting the implementation."`.
   - Unsure: "I wrote the plan in the ticket body." and one short question, as the `grilling` skill writes one, on whether to build it now: `gh issue comment {{NUMBER}} --body-file <file>`.
   - Not a go: `gh issue comment {{NUMBER}} --body "I wrote the plan in the ticket body. Say go when you want me to build it."`.
9. Print <promise>COMPLETE</promise> on a line of its own.
