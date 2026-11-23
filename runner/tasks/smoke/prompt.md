This run checks that a run works end to end. It reads, and posts one reply.

Your reply ends the run: post it after every other change, and end it with `{{REPLY_TAG}}`. Post it whenever you've done the task: it tells the humans the run is over. The run's one reply is step 4's line.

1. Run `sleep {{WAIT}}`.
2. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
3. Print the title it returns.
4. Reply with one line: `gh issue comment {{NUMBER}} --body "I finished the smoke test."`.
5. After your last write, print only <promise>COMPLETE</promise> and stop.
