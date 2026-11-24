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
