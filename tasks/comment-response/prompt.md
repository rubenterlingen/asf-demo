You're answering human input on {{KIND}} #{{NUMBER}} in {{REPO}}, on this run's branch.

The input since the last successful run, each a link to it, or the ID of a deleted comment:

{{CHANGES}}

1. Read the {{KIND}} and its threads: `gh issue view {{NUMBER}} --comments` for a ticket; `gh pr view {{NUMBER}} --comments` and `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments` for a PR. The comment with `asf-status` in it is ASF's own status comment: leave it as it is.
2. Decide what each entry of the list needs, and draft the replies:
   - A clear request on a PR: make the change, commit, push to this branch, and draft a reply saying what changed.
   - A clear request on a ticket: update the plan in the ticket body (`gh issue edit {{NUMBER}} --body-file <file>`), or draft a reply. A ticket's run commits nothing: its code stays as it is.
   - An unclear comment: draft one short question.
   - Input that asks for nothing, such as a thank-you or a deleted comment: no reply.

   This step is done when every entry has its decision.
3. Post every draft now, as the last thing you change. A reply to a review comment goes in its thread: `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments/<id>/replies -f body=<reply>`. Every other reply is a comment on the {{KIND}}: `gh issue comment {{NUMBER}} --body-file <file>`.
4. When one of the replies is a question, add the label: `gh issue edit {{NUMBER}} --add-label needs-human`.
5. Print <promise>COMPLETE</promise> on a line of its own.
