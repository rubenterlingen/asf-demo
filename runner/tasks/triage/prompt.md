You're triaging ticket #{{NUMBER}} in {{REPO}}: deciding what it needs next, a plan or an implementation, telling the humans on it why, and starting it.

Human input ASF hasn't handled yet:

{{CHANGES}}

Your reply is required: it tells the humans what happens next. End it with `{{REPLY_TAG}}`. The run's one reply is step 3's, and it goes before step 4's label, because that label starts the next task.

1. Read the ticket and every comment: `gh issue view {{NUMBER}} --json title,body,labels,comments`. This step is done when you know the ticket's goal, its labels, and every decision its comments settled or left open.
2. Pick the ticket's next step, the first that fits:
   - **Implement**: it has the `planned` label, or its body has a clear goal and acceptance criteria with no decision left open.
   - **Plan**: it's a piece of work, but vague, with open decisions, or without a plan.
   - **Question**: it isn't a piece of work yet: a duplicate of another ticket, or too unclear even to plan.

   This step is done when you can name the step and its reason in one sentence each.

3. Reply on the ticket with one comment: `gh issue comment {{NUMBER}} --body-file <file>`.
   - Implement: "🤖 ASF will implement this ticket: <reason>."
   - Plan: "🤖 ASF will plan this ticket first: <reason>."
   - Question: first add `needs-human`: `gh issue edit {{NUMBER}} --add-label needs-human`. Then reply with the question, as the `grilling` skill writes one, and go on to step 5.
4. Start the step with its label, as two commands: `gh issue edit {{NUMBER}} --remove-label needs-human,agent:plan,agent:implement`, then `gh issue edit {{NUMBER}} --add-label agent:plan` for a plan, or `--add-label agent:implement` for an implementation. The ticket ends with exactly one of the two.
5. Print <promise>COMPLETE</promise> on a line of its own.
