# Open threads

What's in flight or waiting, as of 2026-11-23 10:00 UTC. History up to today: [open-threads-archive](open-threads-archive.md). Add new entries dated, newest last; move closed ones to the archive.

## In flight
- asf-demo#68 merged (8ef35ca, PR #70); first measured run in [timings](timings.md). Throwaway #71 closed.
- asf-demo#69 (conversation in the prompt): grilled 2026-11-23 (ticket body has the plan); building in a Sonnet subagent in /home/user/asf-conv. After merge: one real plan run, compare with run 45151878941.

## Waiting on Ruben
- Live test's first real run: create `asf-tester` (Triage on asf-demo), classic PAT `public_repo`, Actions secret `ASF_TESTER_TOKEN`; then I start `live-test.yml`. See [decision-live-test](decision-live-test.md).
- portfolio PR #97, PR #99, portfolio#87 (old `needs-human`).

## Later
- asf-demo#45 guardrails (branch protection, narrower agent token).
- asf-demo#10 weekly retro. Note: the retro missed the triple answer on #48.
- asf-demo#33 own queue (replace the router), #36 retry retro.

## Schedules
- Daily ASF check 18:17 Europe/Amsterdam (`trig_014oZyDm5YgrpU2rdRBjrEdm`, report only); weekly wiki lint Monday 08:43 (`trig_01DpXWk2SKM2rnkmUMVL5PUd`).
- 2026-11-23: #72 merged (7351c36): conversation in the prompt as escaped XML, body always the request. Run on throwaway #75: no `gh` reads, agent 14.4 s (was 22.4). But plan's "already holds" check misfired: the ask was a sentence in the intro, which isn't there; plan asked a question instead of planning. Needs a wording fix (ask Ruben). #75 closed.
- 2026-11-23: hostile-repo round: threat-model ADR (with #45), sandbox #74 deferred until after the demo, #45 gets option (b) (End pushes, agent Contents: read), trust levels with only asf-demo trusted (ticket after #45). #73 writing-for-agents for agent-file changes. #45 (b) round Q1–Q5 waiting on Ruben.
- 2026-11-23: #45 building (Opus subagent, /home/user/asf-guard): ADR, per-task agent tokens, End pushes and opens the PR, stricter "already in place". Then #76 (trusted targets by repo ID, default 1465190280). After the demo: #74 sandbox, #77 second App for Actions (targets drop Actions: write).
- 2026-11-23: orchestrator direction settled: epic #80 (warm agent per conversation, workers in sandboxes, long-lived host), under it #33, #74, #79 (ASF tool set in domain verbs, MCP; tool list per task = permissions; old route deleted in the same PR). #77 closed (lapses). Direction ADR goes in the next PR after #78. #78 (#45) merge + live check scheduled 13:47 UTC.
- 2026-11-23: #78 (#45) merged by Ruben (258a224). Live: canary 45186604127 success; implement on throwaway #81 (run 45186613595): agent committed, End pushed agent/81, opened PR #82 with agent + agent:review from .asf/pr.md, posted "I opened #82." (~50 s); review on #82 succeeded. #81/#82 closed. Next: direction ADR (orchestrator, #80) in a small PR; then #76 trusted targets; #73 writing-for-agents.
- 2026-11-23: #76 building (Opus subagent, worktree /home/user/asf-trust, branch claude/jolly-davinci-nl2ki6; main checkout /home/user/asf-demo is detached). #73 grilled, plan in the ticket body; I build it myself after #76 merges. Direction ADR (#80) still to do.
- 2026-11-23: #76 → PR #83 (my review: clean). Untrusted: Claude `--setting-sources user`; Copilot `--no-custom-instructions` + ASF instructions in the prompt + `ignoredSkillsLocations`; gap: Copilot still loads the checkout's custom agents and `.claude/commands`. Waiting on Ruben's merge; then a live run on asf-demo (trusted) and one on portfolio (untrusted), then #73.
- 2026-11-23: #76 not planned (Ruben): a target's own agent files always load; containment and keeping asf-demo out is #74 (body updated). PR #83 closed unmerged (reverted on the branch). #73 + ADR 0001 line → PR #84, waiting on Ruben's merge. Next: direction ADR (#80).
- 2026-11-23: no retro ticket on portfolio #99: every retro on Copilot (#60, #64, #82, #83, portfolio #99) was refused reads outside the checkout (Sandcastle passes only `--allow-all-tools`), then emitted COMPLETE anyway, so all green. Implement's skill read is probably refused too. Ruben: `--allow-all-paths` (sandbox #74 later), no signal when blocked, retro scenario + denial check in the live test, rerun only #99 by hand. Ticket #85; Opus subagent building in /home/user/asf-copilot (local branch `local/85`; #84 merged as 1920925, so merge main into claude/jolly-davinci-nl2ki6 and cherry-pick, no force-push). Jira round 1 (ticket tracker + git host seams in #79, per-target config, opaque ticket keys, built with #79) asked, waiting on Ruben.
- 2026-11-23: #84 merged (1920925). #85 → PR #86 (Copilot `--allow-all-paths` via `copilotAnyPath` in lib/agent.ts; no reply/signal when blocked; live test checks agent logs for denials). Waiting on Ruben's merge; then dispatch retro.yml on portfolio #99 by hand. Jira round 2 asked (route = provider + config pairs project↔repo; ticket-side tasks on Jira for the demo; runner does all Jira I/O behind an interface; same labels; service account + webhook); need demo date + Jira site/project. Direction ADR (#80) still to do.
- 2026-11-23 17:18 daily check: 86 asf-demo runs in 24 h, none failed or cancelled. Agent-log scan of the 51 task runs: denials only in the retros (#60, #83, portfolio #99), i.e. #85. Waiting on Ruben: asf-demo PR #86; portfolio PR #101 (orange title, agent:review), PR #97 and #87 (`needs-human`, old). From now on the daily check also greps agent logs for denials, since green runs hid #85.
- 2026-11-23: #86 merged (69e8f5e). Retro rerun on portfolio #99 by hand: my dispatch was blocked by the session's permission check; asked Ruben to run it or allow it. Jira grilled (3 rounds + access round): plan in #87 (service account + webhook, runner does all tracker I/O, labels, Edit issues + `atlassian` accounts only, comment-property tags, ADF↔Markdown, two PRs). #88 Forge after the demo (spike first). PR 1 (tracker interface, GitHub only) building: Opus subagent, worktree /home/user/asf-jira, local branch `local/87`, told to use /implement and /writing-for-agents. PR 2 needs Ruben's Jira site + project.
- 2026-11-23: Ruben has no Jira site or project yet; he'll say when. PR 2 of #87 waits on that; PR 1 builds meanwhile. #87's human-input rule: Edit issues, checked at setup, project role in config if too broad.
