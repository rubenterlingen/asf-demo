# Spec: review task and triage on PRs (asf-demo #6), agreed with Ruben 2026-11-21

1. **Review task** (`runner/tasks/review/prompt.md`, `.github/workflows/review.yml`, lib/tasks.ts, lib/routes.ts). Runs `/code-review` only (Standards and Spec axes; no fact-check, no target-repo extra checks for now) against the PR's base, reading the diff cold. Posts **one GitHub review with event COMMENT** (never APPROVE or REQUEST_CHANGES): inline comments tagged Standards or Spec, plus a short summary. The review's body is the run's **reply** and ends with the hidden reply tag. If the run fails, the usual fallback reply: "I couldn't finish reviewing this. Reply to try again." Working comment: "Reviewing…".
   - Spec axis: the plan in the ticket the PR closes ("Closes #n"); with no linked ticket, the review skips Spec and says so in the summary.
   - Findings wait for a person; the review starts no other run. A reply such as "fix 1 and 3" starts comment response.
2. **`agent:review` means "ASF reviews this PR"**: adding it starts a review; every later push to a PR with `agent:review` (pull_request synchronize, by ASF or a person) starts a new review. Removing the label stops that.
3. **Implement labels its own PR**: `gh pr create --label agent --label agent:review` in one call, never separate label calls.
4. **Triage on PRs**: `agent` added to a PR without `agent:review` starts triage. It can start a comment response (unanswered human input since ASF's last reply: questions and change requests; comment response decides answer/change/hand-off) and/or a review (adds `agent:review`), side by side, or reply that there's nothing to do. Comment response is started through the existing input-pending signal. Before setting a label it re-checks; if `agent:review` appeared meanwhile it leaves labels alone and says a review is already running.
5. **One rule for tickets and PRs**: `agent` added next to a task label (`agent:plan`, `agent:implement`, `agent:review`) starts nothing (no 👀 either, as on tickets); the task label starts its task.
6. Glossary: **Review** (the task), `agent:review` in docs/agents/triage-labels.md if labels are listed there.

## Round 2 (Ruben, 2026-11-21)
- A push by someone other than the App resets the chain guard (not input; no comment response).
- After a failed review, "try again" → comment response restarts it by removing and re-adding `agent:review`.
- Findings outside the diff go in the review summary; on a 422, retry once with them moved there.
- **Automatic retries, all tasks** (supersedes "no automatic retry" from spec-pr35-round2 round 3): a failed or timed-out run (not cancelled by hand, not stopped by new input) restarts its task while the chain guard allows; quiet while retrying (no reply, 👀 kept); final reply "I couldn't finish … after 3 tries. Reply to try again." Retro ticket: asf-demo #36.
- **Conversation snapshot tests**: per main scenario, what a person sees (comments, reactions, labels) as text files in the repo, so PR diffs show user-visible changes. Why: the portfolio#87 screenshot (two bot comments, a wrong "planned") passed tests because the tests asserted the spec, and the fake agent doesn't show a real conversation.
