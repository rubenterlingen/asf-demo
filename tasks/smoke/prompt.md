This run checks that an ASF run works end to end. It only reads.

1. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
2. Print the title it returns.
3. Print <promise>COMPLETE</promise> on a line of its own.
