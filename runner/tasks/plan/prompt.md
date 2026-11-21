You're grilling ticket #{{NUMBER}} in {{REPO}} in its comments, on this run's branch, `agent/{{NUMBER}}`. The humans answer there, between your runs.

Human input since the last successful run:

{{CHANGES}}

Your reply ends the run: post it after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over. The run's one reply is step 3's round or step 6's line. The comment with `asf-status` in it is ASF's intro comment: leave it as it is.

1. Read the ticket and every comment: `gh issue view {{NUMBER}} --comments`. Your earlier rounds and their answers are in the comments. An entry above that links to your own round means a human ticked or unticked its `👍 Agree with all recommendations` box: ticked, or a reply of just `👍`, is yes to every recommended answer in that round.
2. Grill with docs, which means the `grilling` and `domain-modeling` skills together, against the ticket and this codebase. Settle every decision you can from the answers so far. Each term and decision that settles goes into `GLOSSARY.md` or an ADR, as those skills say; commit those docs and push them to this branch. This run commits docs only.
3. When the frontier still has questions, add the label `gh issue edit {{NUMBER}} --add-label needs-human`. Then post the round as one comment, in the `grilling` skill's numbered format with a recommended answer each, and end it with the line `- [ ] 👍 Agree with all recommendations`: `gh issue comment {{NUMBER}} --body-file <file>`. Print <promise>COMPLETE</promise> on a line of its own, and stop.
4. When the frontier is empty, write a `## Plan` section at the end of the ticket body, under the original text, and keep the original text as it is. The plan has the goal, the acceptance criteria, what's out of scope, and a diagram as a fenced `mermaid` block that shows the change. Save it with `gh issue edit {{NUMBER}} --body-file <file>`.
5. Swap the labels: `gh issue edit {{NUMBER}} --remove-label agent:plan --add-label planned`.
6. Reply with one line: `gh issue comment {{NUMBER}} --body "🤖 ASF wrote the plan in the ticket body."`.
7. Print <promise>COMPLETE</promise> on a line of its own.
