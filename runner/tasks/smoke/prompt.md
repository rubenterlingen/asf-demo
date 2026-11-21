This run checks that an ASF run works end to end. It reads, and posts one reply.

1. Run `sleep {{WAIT}}`.
2. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
3. Print the title it returns.
4. Reply with one line, as your last change: `gh issue comment {{NUMBER}} --body "🤖 ASF finished the smoke test."`. The reply is required: it tells the humans the run is over.
5. Print <promise>COMPLETE</promise> on a line of its own.
