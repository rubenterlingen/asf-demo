# GitHub traps

Learned on 2026-11-20:
- No event (webhook or Actions) for reactions: a 👍 can't trigger anything.
- A concurrency group keeps one pending run; a third event cancels the pending one.
- `workflow_dispatch` needs the workflow file on the default branch (stub it on `main` first).
- Re-adding a label is the only way to send `labeled` again.
- In a composite action, `exec node …` or a cancelled job signals bash, not node.
- Sandcastle `noSandbox()` ignores the abort signal; `run.ts` exits after 2 s.
- A `GITHUB_TOKEN` `repository_dispatch`/`workflow_dispatch` does start workflows.
- Apps can't be @-mentioned usefully (no autocomplete, no notification).
- GraphQL `editor` on a comment is its last editor (used for the Agree box).
- The run that sends `input-pending` is still in progress during its post step.
