This run checks that an ASF run works end to end. It only reads.

1. Run `sleep {{WAIT}}`.
2. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
3. Print the title it returns.
4. Print <promise>COMPLETE</promise> on a line of its own.
