# Working agreements

Agreed with Ruben on 2026-11-20:

- Grilling (`/grill-with-docs`) happens in this session, with Ruben. In chat, use the grilling skill's format exactly: `❓ **Qn** - **title**: body`, then `➡️ recommendation`, `---` between questions, each worded so "yes" accepts. No 👍 Agree box, no "Reply 👍" line and no A/B/C headings: that style is ASF's, on GitHub (Ruben, 2026-11-20).
- Building goes to background subagents with a fresh context, each running `/implement` → PR, pointed at the ticket and wiki pages. Agent-facing files are written with `writing-for-agents`. See [preferences](preferences.md). Exception (Ruben, 2026-11-21): a change of a few lines I do myself, following `/implement`, in a small PR.
- Retro (`retro` skill) on about one in five subagent sessions, those where something went wrong first. ASF's own task runs wait for the retro task (asf-demo#7).
- Schedules, Europe/Amsterdam, firing into this session: a weekly wiki lint (Monday morning) and a daily ASF check (failed task runs, PRs waiting on Ruben, tickets on `needs-human`) that only reports.
- This wiki lives on the orphan branch `chief-of-staff` of `asf-demo`, pushed directly, no PRs.
- Session limit: code pushes only to `claude/jolly-davinci-nl2ki6`, so one code PR is open at a time; `portfolio` is read-only here; Actions variables and secrets are Ruben's to set.

- Context: on 2026-11-20 this session reached ~500k tokens. Durable knowledge goes into this wiki first, so compaction or a fresh session loses little. Schedules (`trig_014oZyDm5YgrpU2rdRBjrEdm` daily, `trig_01DpXWk2SKM2rnkmUMVL5PUd` weekly) are bound to this session.

Learned on 2026-11-21: a general-purpose build subagent has no Agent tool, so `/implement`'s `code-review` step runs both axes in the builder's own context. Retro candidate: run code review from this session instead, after the subagent reports.

Token use, agreed with Ruben on 2026-11-23 (supersedes the above where they differ):
- Build subagents run on Opus (Ruben, 2026-11-23, reverting Sonnet the same day), in a worktree of their own, with /implement + writing-for-agents, but skip /implement's code-review step: I do one combined review of the diff here.
- Building stays in this session's subagents, not the factory: the factory's Copilot has a capped token budget.
- No polling: turn on auto-merge for a PR I'm allowed to merge, and look once later. One wake-up per live check.
- Manual live tests only for routing or code changes; prompt-only changes wait for the weekly live test.
- Compact or start fresh after each finished round (the wiki carries the state). Grill rounds: 4–5 questions, short bodies.
- Agent worktrees: the session's cwd may not be a repo, so create the worktree by hand (`git worktree add`) and point the subagent at it.
- Learned on 2026-11-23: don't comment from Ruben's account on a ticket or PR with the `agent` label unless a factory run is wanted: the comment starts a comment response. Put decisions in the ticket body or the PR instead.
- Setup steps for Ruben (Jira, secrets): written out in chat after the PR merges, not a /wizard (Ruben, 2026-11-23).
- Implementation happens in this session (Opus subagents), not through ASF's own implement runs (Ruben, 2026-11-24).

## Updates (2026-11-30, supersede the above where they differ)
- Since 2026-11-26 (Ruben): builders follow /implement in full, including its code-review step (run in the builder's own context, both axes), and /writing-for-agents; I re-run the suite, typecheck and the web build before pushing.
- Merges: I merge a PR only after CI is green and Ruben's explicit OK for that PR; I watch it with subscribe_pr_activity plus one 50-min safety check-in, not polling.
- portfolio: issues can be filed from here (portfolio#113, 2026-11-28); code pushes still only to asf-demo's dev branch.
- GitHub access (2026-11-30): the built-in GitHub MCP tools are retired; `gh api` REST only (no GraphQL, no `gh pr`/`gh issue`). Review threads, auto-merge and draft state are under `repos/{o}/{r}/pulls/{n}/ccr/`.
- The dev branch is deleted on merge; restart it from origin/main. A closed-unmerged PR's commits are undone with a revert commit, never a force push.

## Token use (Ruben, 2026-12-01; supersedes the above where they differ)
Measured: the big builders dominate (#79: 386 steps, 163M tokens re-read, 661k max context; #119 PR 1: 307 steps, 148M, 745k), small ones ~7–8M, research 4–7M; this session 200–500k per step. The factory's own runs use Copilot, not Claude.
- Q241: build in slices, one fresh builder per ~one-commit slice (<~150 steps); the next slice starts from the commits.
- Q242: builder prompts: test/build output to a file, only summary and failures back; read by line range and grep; targeted tests during work, the full suite once at the end; scope fixed before launch, never added to a running builder.
- Q243: builders skip /implement's code-review step; I run a fresh reviewer on the diff + spec + standards (both axes) after the report.
- Q244: builders on Sonnet by default; Opus only for design-heavy slices (run loop, classifier, security boundary); I name the model at launch.
- Q245: compact after every finished round and whenever context passes ~200k; schedules stay in this session.

## Schedules stopped (Ruben, 2026-12-26)
All recurring scheduled tasks are disabled, not deleted: the daily ASF check (`trig_014oZyDm5YgrpU2rdRBjrEdm`), the weekly wiki lint (`trig_01DpXWk2SKM2rnkmUMVL5PUd`) and the morning usage-window ping (`trig_015ni6SVqn6e8WHFCrws2u3R`). Re-enable with update_trigger `enabled: true` only when Ruben asks.
