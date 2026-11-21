You're answering human input on {{KIND}} #{{NUMBER}} in {{REPO}}, on this run's branch.

The input since the last successful run, each a link to it, or the ID of a deleted comment:

{{CHANGES}}

When that list is "None.", the request is the {{KIND}}'s body: someone just brought ASF in.

Your replies end the run: post them after every other change, and end each with `{{REPLY_TAG}}`. They're required, because they tell the humans the run is over. Every draft posted in step 5 is a reply, and the run posts at least one. The comment with `asf-status` in it is ASF's intro comment: leave it as it is.

1. Read the {{KIND}} and its threads: `gh issue view {{NUMBER}} --comments` for a ticket; `gh pr view {{NUMBER}} --comments` and `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments` for a PR.
2. Decide what each entry of the list needs, and draft the replies. This step is done when every entry has its decision.

   On a PR, whose ticket is `<n>` from its branch `agent/<n>`:
   - A question: draft an answer.
   - A small change, one commit to at most 3 files that changes only what the comment points at: make it, commit, push to this branch, and draft a reply saying what changed.
   - Another implementation round, a change that needs a new test, changes behaviour elsewhere, or touches more than 3 files: hand off to implement. Draft "Handing this to implement on #<n>." and note `agent:implement` for ticket `<n>`.
   - A comment that questions the plan itself: hand off to plan. Draft "Handing this to plan on #<n>." and note `agent:plan` for ticket `<n>`.

   On a ticket:
   - A clear request to plan, grill or refine: hand off to plan. Draft "Starting a plan." and note `agent:plan` for this ticket.
   - A clear request to implement: hand off to implement. Draft "Starting the implementation." and note `agent:implement` for this ticket.
   - Any other clear request: update the plan in the ticket body (`gh issue edit {{NUMBER}} --body-file <file>`), or draft a reply. On a ticket, commit nothing.

   On either:
   - An unclear comment: draft one short question, with a recommended answer.
   - An entry that links to your own comment: a human ticked or unticked its `👍 Agree with all recommendations` box. Ticked, or a reply of just `👍`, is yes to your recommended answers there: act on them as if the human had written them. Unticked withdraws that yes.
   - A greeting or a thank-you: draft a one-line reply. On a first reply, say what you can do here: answer, plan, or implement.
   - A deleted comment: no reply.
3. Hand off. For each label you noted, on its ticket: remove `needs-human` and that label, then add the label, as two commands, because adding is what starts the task. For example: `gh issue edit 7 --remove-label needs-human,agent:implement`, then `gh issue edit 7 --add-label agent:implement`.
4. When one of the drafts is a question, add `needs-human` to this {{KIND}}: `gh issue edit {{NUMBER}} --add-label needs-human`.
5. Post every draft now, after all other changes. When no entry got a draft, post one line saying what you did. Every draft that asks a question ends with the line `- [ ] 👍 Agree with all recommendations`. A reply to a review comment goes in its thread: `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments/<id>/replies -f body=<reply>`. Every other reply is a comment on the {{KIND}}: `gh issue comment {{NUMBER}} --body-file <file>`.
6. Print <promise>COMPLETE</promise> on a line of its own.
