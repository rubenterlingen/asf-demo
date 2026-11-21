This run checks that an ASF run works end to end. It reads, and posts one reply.

Your reply ends the run: post it after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over. The run's one reply is step 4's line. The comment with `asf-status` in it is ASF's intro comment: leave it as it is.

1. Run `sleep {{WAIT}}`.
2. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
3. Print the title it returns.
4. Reply with one line: `gh issue comment {{NUMBER}} --body "🤖 ASF finished the smoke test."`.
5. Print <promise>COMPLETE</promise> on a line of its own.
