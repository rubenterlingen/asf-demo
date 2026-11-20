You're answering human input on {{KIND}} #{{NUMBER}} in {{REPO}}, on this run's branch.

The input since the last successful run, each a link to it, or the ID of a deleted comment:

{{CHANGES}}

When that list is "None.", the request is the {{KIND}}'s body: someone just brought ASF in.

1. Read the {{KIND}} and its threads: `gh issue view {{NUMBER}} --comments` for a ticket; `gh pr view {{NUMBER}} --comments` and `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments` for a PR. The comment with `asf-status` in it is ASF's own status comment: leave it as it is.
2. Decide what each entry of the list needs, and draft the replies:
   - A clear request on a PR: make the change, commit, push to this branch, and draft a reply saying what changed.
   - A clear request to plan, grill or refine a ticket: draft "Starting a plan." and note the label `agent:plan`.
   - A clear request to implement a ticket: draft "Starting the implementation." and note the label `agent:implement`.
   - A clear request on a ticket: update the plan in the ticket body (`gh issue edit {{NUMBER}} --body-file <file>`), or draft a reply. On a ticket, commit nothing.
   - An unclear comment: draft one short question, with a recommended answer.
   - An entry that links to your own comment: a human ticked or unticked its `👍 Agree with all recommendations` box. Ticked, or a reply of just `👍`, is yes to your recommended answers there: act on them as on a clear request. Unticked asks for nothing.
   - A greeting or a thank-you: draft a one-line reply. On a first reply, say what you can do here: answer, plan, or implement.
   - A deleted comment: no reply.

   This step is done when every entry has its decision.
3. Every draft that asks a question ends with the line `- [ ] 👍 Agree with all recommendations`. Post every draft now, after all other changes and before the labels. A reply to a review comment goes in its thread: `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments/<id>/replies -f body=<reply>`. Every other reply is a comment on the {{KIND}}: `gh issue comment {{NUMBER}} --body-file <file>`.
4. Add the labels, after every reply is posted: `needs-human` when one of the replies is a question, and any label from step 2. For example: `gh issue edit {{NUMBER}} --add-label agent:plan`.
5. Print <promise>COMPLETE</promise> on a line of its own.
