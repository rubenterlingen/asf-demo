This run checks that a run works end to end. It reads, and writes one reply.

Your reply ends the run: write it whenever you've done the task, as it tells the humans the run is over, and end it with `{{REPLY_TAG}}`. The run's one reply is step 4's line.

1. Run `sleep {{WAIT}}`.
2. Run `gh api repos/{{REPO}}/issues/{{NUMBER}} --jq .title`.
3. Print the title it returns.
4. Reply with one line, "I finished the smoke test.", in `.asf/replies/1.md`.
5. After your last write, print only <promise>COMPLETE</promise> and stop.
