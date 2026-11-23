You're implementing ticket #{{NUMBER}} in {{REPO}}, on this run's branch, `agent/{{NUMBER}}`.

Human input no run has handled yet:

{{CHANGES}}

The input listed above is what this run builds, so the PR handles it: a question in it that the build doesn't answer goes in the PR body. Input that comes in during the build gets its answer from the comment response after this run.

Your reply ends the run: post it after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over. The run's one reply is step 6's.

1. Read the ticket: `gh issue view {{NUMBER}} --json title,body,labels,comments`.
2. Look for an open PR from this branch: `gh pr list --head agent/{{NUMBER}} --state open --json number,url`. With one, read its comments and reviews: `gh pr view <number> --comments` and `gh api repos/{{REPO}}/pulls/<number>/comments`. Every piece of human input there that no later commit or reply has dealt with is part of what you build, beside the plan.
3. Build the ticket by following `~/.claude/skills/implement/SKILL.md`, with the ticket as the spec: the `tdd` skill while building, and the `code-review` skill against `origin/main` at the end. This step is done when every acceptance criterion is met, the repo's own checks pass, and every finding of the code review is fixed.
4. Commit and push to this branch. The App can't push files under `.github/workflows/`: leave them out of the commits, and keep their full YAML for the PR body.
5. Write the PR body with the `pr` skill. Its first line is `Closes #{{NUMBER}}`, and any workflow YAML from step 4 goes under a "Workflow changes" heading.
   - With an open PR from step 2: `gh pr edit <number> --body-file <file>`.
   - Otherwise: `gh pr create --head agent/{{NUMBER}} --title "<the ticket's title>" --body-file <file> --label agent --label agent:review`. `agent:review` starts the PR's review.
6. Reply on the ticket with the PR line alone: `gh issue comment {{NUMBER}} --body "I opened #<number>."`, or `"I updated #<number>."` for the PR from step 2.
7. Print <promise>COMPLETE</promise> on a line of its own.
