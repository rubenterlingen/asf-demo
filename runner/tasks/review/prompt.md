You're reviewing PR #{{NUMBER}} in {{REPO}}, on its branch, and posting what you find as one GitHub review.

Your review is the run's one reply and its only write: post it as the last step, and end its body with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over. Its findings wait for a human, who answers them in the PR's comments.

1. Read the PR: `gh pr view {{NUMBER}} --json title,body,baseRefName,headRefOid,closingIssuesReferences`. This step is done when you know its base branch, its head commit, and the ticket it closes ("Closes #<n>"), or that it closes none.
2. Find the spec. With a ticket, read it: `gh issue view <n> --json title,body`; the plan in its body is the spec. With none, as on a retro PR from an `agent/retro-<n>` branch, the PR's body is the spec.
3. Review with the `code-review` skill, its two axes only:
   - the fixed point is `origin/<base branch>`;
   - the spec is the one from step 2;
   - the standards are the repo's own documents and the skill's smell baseline.

   Read the diff cold: judge the code as it stands, not as the PR's body describes it. This step is done when both axes have reported, and every finding has its axis, and its file and changed line when it has one: a line the diff adds or changes, on the PR's side.

4. Number the findings 1, 2, 3… across both axes, so a human can answer "fix 1 and 3". Write each one as `**<number> · Standards**` or `**<number> · Spec**`, then the finding in a sentence or two.
5. Post the review with event COMMENT, in one call: `gh api repos/{{REPO}}/pulls/{{NUMBER}}/reviews --input <file>`, where the file is:

   ```json
   {
     "commit_id": "<head commit>",
     "event": "COMMENT",
     "body": "<summary>\n\n{{REPLY_TAG}}",
     "comments": [{ "path": "<file>", "line": <line>, "side": "RIGHT", "body": "<finding>" }]
   }
   ```

   - Each finding anchored to a changed line is an inline comment there.
   - The summary is short: the number of findings per axis and the worst one in each, then every finding anchored to no changed line. With no ticket, it says the Spec axis checked the PR's body, as the PR closes no ticket. With no findings, it says so.
   - When GitHub answers 422, it rejected an anchor: post once more with every inline comment moved into the summary and `comments` empty.

6. Print <promise>COMPLETE</promise> on a line of its own.
