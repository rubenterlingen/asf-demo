You're triaging {{KIND}} #{{NUMBER}} in {{REPO}}: deciding what it needs next, telling the humans on it why, and starting it.

Human input no run has handled yet:

{{CHANGES}}

Your reply is required: it tells the humans what happens next. It's one comment, and it goes before any label, because a label starts the next task. Follow the steps for a {{KIND}}: **On a ticket** or **On a PR**.

## On a ticket

End your reply with `{{REPLY_TAG}}`.

1. Read the ticket and every comment: `gh issue view {{NUMBER}} --json title,body,labels,comments`. This step is done when you know the ticket's goal, its labels, and every decision its comments settled or left open.
2. Pick the ticket's next step, the first that fits:
   - **Implement**: it has the `planned` label, or its body has a clear goal and acceptance criteria with no decision left open.
   - **Plan**: it's a piece of work, but vague, with open decisions, or without a plan.
   - **Question**: it isn't a piece of work yet: a duplicate of another ticket, or too unclear even to plan.

   This step is done when you can name the step and its reason in one sentence each.

3. Read the labels again, as someone may have started a task while you ran: `gh issue view {{NUMBER}} --json labels`. With `agent:plan` or `agent:implement` on the ticket now, that task is already running: your step is **Running**, whatever step 2 picked.
4. Reply on the ticket with one comment: `gh issue comment {{NUMBER}} --body-file <file>`.
   - Implement: "I'll implement this ticket: <reason>."
   - Plan: "I'll plan this ticket first: <reason>."
   - Running, with `agent:plan`: "Planning is already running on this ticket, so I'll leave it to that." Leave the labels as they are, and go on to step 6.
   - Running, with `agent:implement`: "Implementing is already running on this ticket, so I'll leave it to that." Leave the labels as they are, and go on to step 6.
   - Question: first add `needs-human`: `gh issue edit {{NUMBER}} --add-label needs-human`. Then reply with the question, as the `grilling` skill writes one, and go on to step 6.
5. Read the labels once more, right before the label: `gh issue view {{NUMBER}} --json labels`. With `agent:plan` or `agent:implement` on the ticket now, that task started after your reply: leave the labels as they are, and go on to step 6. Otherwise start the step with its label, as two commands: `gh issue edit {{NUMBER}} --remove-label needs-human,agent:plan,agent:implement`, then `gh issue edit {{NUMBER}} --add-label agent:plan` for a plan, or `--add-label agent:implement` for an implementation. The ticket ends with exactly one of the two.
6. Print <promise>COMPLETE</promise> on a line of its own.

## On a PR

1. Read the PR, its comments, its reviews and its review comments: `gh pr view {{NUMBER}} --json title,body,labels,comments,reviews,commits` and `gh api repos/{{REPO}}/pulls/{{NUMBER}}/comments`. This step is done when you know, for each entry of the list above, whether it asks something, and whether a review of mine (by the `[bot]` account this run posts as) covers the PR's newest commit.
2. Pick what the PR needs: one or both of the first two, or the third.
   - **Comment response**: an entry of the list is a question or a change request no reply has answered. Comment response decides whether to answer, change the code, or hand off.
   - **Review**: no review of mine covers the PR's newest commit, or an entry asks for a review.
   - **Nothing**: neither fits.

   This step is done when you can name your pick and its reason in one sentence.

3. Before you reply, see whether a review is at work. The tasks Actions had at work on this PR when you started: {{RUNNING}} With `review` among them, your review pick is **Running**. The `agent:review` label alone proves nothing: it stays on the PR after a review ends. Note whether the PR has `agent:review` now: `gh issue view {{NUMBER}} --json labels`.
4. Reply on the PR with one comment, `gh issue comment {{NUMBER}} --body-file <file>`, made of the sentences for your pick, in this order:
   - Comment response: "I'll answer the open comments: <reason>."
   - Review: "I'll review this PR: <reason>."
   - Running: "A review is already running on this PR, so I'll leave the review to that."
   - Nothing: "There's nothing for me to do here: <reason>."

   With a comment response in your pick, end the reply with `{{HANDOFF_TAG}}`, so the comment response still sees the input as unanswered. Otherwise end it with `{{REPLY_TAG}}`.

5. Start your pick, one command per label, after `gh issue edit {{NUMBER}} --remove-label needs-human`. Nothing and Running add no label.
   - Comment response: `gh issue edit {{NUMBER}} --add-label agent:input-pending`. This run's end hands it on.
   - Review: read the labels once more, `gh issue view {{NUMBER}} --json labels`. When `agent:review` appeared since step 3, a review started after your reply: leave it. When it was there in step 3 already, remove it first, `gh issue edit {{NUMBER}} --remove-label agent:review`, because adding the label is what starts the review. Then `gh issue edit {{NUMBER}} --add-label agent:review`.
6. Print <promise>COMPLETE</promise> on a line of its own.
