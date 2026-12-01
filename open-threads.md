# Open threads

What's in flight or waiting. Older entries: [open-threads-archive](open-threads-archive.md) (up to 2026-11-26). Add new entries dated, newest last; move closed ones to the archive.

## Current state (2026-11-30)
- Direction: the kit on the customer's CI, platform mode first; spec asf-demo #119; decisions in [decision-kit-pivot](decision-kit-pivot.md). Hosted route parked (#80, #116, branch archive/sandbox-route).
- Merged since the pivot: #120 (tool token reads Contents), #121 (rename ASF → factory, tags too; ASF_* settings as fallback).
- Waiting on Ruben: go for the #119 build; portfolio PR #114 (asf:setup → factory:setup; code tasks run without setup until merged), PR #112, PR #97, #87 (needs-human).
- Schedules: daily check 18:17 Europe/Amsterdam (`trig_014oZyDm5YgrpU2rdRBjrEdm`, report only); weekly wiki lint Monday 08:43 (`trig_01DpXWk2SKM2rnkmUMVL5PUd`).
- GitHub access (2026-11-30): the built-in GitHub MCP tools are retired; use `gh api` REST only (no GraphQL, no `gh pr`/`gh issue`); `subscribe_pr_activity` still works.

## 2026-11-27: PIVOT (Ruben)
- Away from SaaS: we teach customers what's possible and help them set ASF up in their own environment (one team/repo, or via their platform team), with the building blocks from this repo. Likely stick with GitHub Actions, no separate hosting (maybe the webhook). Foundry (Azure) is in.
- #117 on hold (CI green, NOT merged). Grill open: Q160 close #117 + archive branch (needs Ruben's OK to push archive/sandbox-route), park #80/#116; Q161 one-repo mode on native Actions triggers, no receiver (GITHUB_TOKEN events don't start workflows → App token for the tools); Q162 versioned reusable workflows + composite action + skills; Q163 Azure Pipelines only when a customer needs it, #111 as the Boards demo; Q164 repo as teaching kit (README per building block, two setup guides, live test = acceptance test).
- Foundry research running in background → research-foundry-2026-11-27.md.
- Ruben: Q160 yes → #117 closed unmerged, work pushed to archive/sandbox-route (8b37843); #80 and #116 titled [Parked]. Q162 skipped for now. Q163, Q164 yes. Q161 asked back: does triage still work without the receiver? (answered: yes, the route step moves into the workflow; Q165 concurrency groups for the lock, Q166 job-level if for own events).

## 2026-11-27 daily check
- First real use of the #79 tool route (Ruben, ~11:14–11:26 UTC): portfolio #111 triage → plan ×2 → implement (opened PR #112) → review → comment response all green; POR-4 triage + plan green; canary + smoke #44 green; retro on #117 green.
- FAILED: comment-response on portfolio PR #112, try 3 (run 45990326051): "The agent never emitted the completion signal (3 iterations)" after only 22 s; tries 1–2 cancelled (new input / retry). Cause not yet read (needs the sandcastle-log-45990326051-1 artifact). Possibly the retry's earlier-writes list or a refused duplicate ended each iteration at once. To look into.
- Waiting on Ruben: portfolio PR #112 (header orange, open), PR #97, #87 needs-human (old).
- Ruben 2026-11-27: Q171 yes (kit defaults to the customer's CI; cloud later for platform teams after a pilot), Q172 yes (core host-agnostic, ADR). Foundry skipped for now (research kept). Grill open: Q173–Q177 (one run per subject chaining phases, plan auto-go opt-in label, phase checklist comment, phase checkpoints, one review fix round); Q165/Q166 after.
- Q173–Q192 settled except Q181/Q182/Q184/Q185; see [decision-kit-pivot](decision-kit-pivot.md).
- Spec #119 filed (platform mode). Builder on the tool token fix. Then rename PR, then #119.
- Token fix: PR asf-demo#120 (400398f): review's `commit { oid }` in the subject query needs Contents: read; TOOLS_TOKEN gains contents: read; fake GitHub now enforces token permissions. 340 tests. Watching CI; merge needs Ruben's OK.
- 2026-11-27 21:33: #120 merged (5d96e08): tool token reads Contents; comment response on reviewed PRs works again. MCP tools stay central in #119 (per-phase tool lists, hand_off, reply tags, token holder, tracker adapter). Open: Q198 scope holds allowed repos, tools take `repo` from it; Q199 runner owns per-run state across phases, servers stateless. Next: rename PR.
- Q198–Q202 yes (scope repo list; runner owns run state; agent as its own OS user without sudo, tokens only in the server, pkill before End; setup guide requires branch protection, minimal App, scoped Jira user; threat model in README/ADR). #119 body updated. Next: rename builder.
- Rename: PR asf-demo#121 (bc99bff, 343 tests). Fallback FACTORY_X || ASF_X in workflows and receiver (setting()). Kept: hidden tags asf-*, Jira `asf` property, asf-route-/asf-journal-, asf-demo, asf-tester. After merge: portfolio's asf:setup → factory:setup (ticket for the factory, if Ruben agrees). New FACTORY_* names listed in the PR.
- 2026-11-28: Ruben: hidden tags say factory too, no back-compat (no real users). 29858e8 on #121: factory-reply/-working/-paused/-status, Jira property `factory`, factory-route-, factory-journal-. 343 tests. Fallback only for settings (FACTORY_X || ASF_X). Waiting: Ruben's OK to merge #121, and portfolio's asf:setup rename (ticket for the factory or by hand).
- 2026-11-28 09:39: #121 merged (squash 1451ca0): rename to factory incl. hidden tags. Filed portfolio#113 (agent:implement): asf:setup → factory:setup, done by the factory itself. NEXT: #119 (platform mode) build; watch portfolio#113's implement run (first run after the rename).

## 2026-11-28 daily check
- All green in 24 h: portfolio#113 implement → PR portfolio#114 (asf:setup → factory:setup, one-line diff, correct) → review (0 findings, tag `factory-reply`: new tags work); canary + smoke #44 after the rename; retro on #120. No failed or cancelled runs.
- Waiting on Ruben: portfolio PR #114 (merge it so code tasks get setup again), #112, #97, #87 (needs-human).
- Waiting on Ruben's go: build #119.

## 2026-11-29 daily check
- Quiet: only the canary + smoke on #44 (green). No failed or cancelled runs.
- Still waiting on Ruben: portfolio PR #114 (setup rename; code tasks run without setup until merged), #112, #97, #87 (needs-human); go for the #119 build.
- 2026-11-30: Ruben: keep our factory tools for now (vendor GitHub/Atlassian MCP servers not used; read-only option not pursued yet).

## 2026-11-30: before compaction (state to resume from)
- Merged: #115 (#79 factory tools), #120 (token reads Contents), #121 (rename to factory incl. hidden tags; ASF_* settings fallback). Parked: #80, #116 (archive/sandbox-route). Foundry skipped. Vendor GitHub/Atlassian MCP not used (Ruben, 2026-11-30).
- Spec: asf-demo #119 (platform mode), all decisions Q160–Q202 in its body and in [decision-kit-pivot](decision-kit-pivot.md).
- Proposed build split for #119 (not yet agreed): PR 1 one run per subject (phases, checklist comment, state from GitHub, limits, one fix round, concurrency groups); PR 2 Jira via Automation workflow_dispatch; PR 3 several repos per ticket (scope repo list, App token); PR 4 agent as its own OS user + docs (threat model, setup guides). Each with an Opus builder (/implement, /writing-for-agents), my re-run of tests and the web build, merge only with Ruben's OK.
- Waiting on Ruben: (1) merge portfolio#114 (factory:setup); (2) go for the #119 build and the split above; (3) retro on #117/#120 or drop the "retro every ~5th build" agreement; (4) old: portfolio PR #112, PR #97, #87.
- GitHub from this session: `gh api` REST only (no GraphQL, no gh pr/issue); subscribe_pr_activity for watching PRs. Dev branch claude/jolly-davinci-nl2ki6, restart from origin/main after each merge.
- NEXT after compaction: read index.md, working-agreements.md, this file; then ask Ruben items (2) and (3) if still open, and start #119 PR 1 on his go.

## 2026-11-30: #119 grill round 2 settled
- Q203–Q212 yes (see [decision-kit-pivot](decision-kit-pivot.md)); #119 body updated. Building PR 1 now (Opus builder, worktree). Still open: portfolio#114 merge, retro question, #112/#97/#87.

## 2026-11-30 daily check (17:17 UTC)
- portfolio#114 merged (factory:setup); code tasks get setup again.
- FAILED: first-ever scheduled Live test (run 46466700347): "FACTORY_TESTER_TOKEN is not set" — neither FACTORY_TESTER_TOKEN nor ASF_TESTER_TOKEN is a repo secret. Ruben to add the tester account's token, or drop the weekly schedule until #119 reshapes the live test.
- Canary + smoke #44 green. Still waiting: portfolio PR #112, #97, #87 (needs-human).
- PR 1 builder hit the usage limit at ~15:00 UTC, resumed 18:11.
- 2026-11-30: gh-aw review: Q232/Q233/Q235 no, for later (see decision-kit-pivot). Q230/Q231/Q234 yes; in #119 body.

## 2026-12-01
- PR 1 of #119 open: asf-demo#122 (4 commits incl. my fix: factory code from the default branch, never a PR's ref). 217 tests, web build OK. Watching with subscribe_pr_activity. Merge needs Ruben's OK + green CI.
- Q236–Q240 yes (in #119 body): PR 1b = Q215–Q229 in 3 slices + Q240; after #122 merges, Ruben turns the App webhook off and removes Upstash (I write the steps).
- Token use: Q241–Q245 yes, see working-agreements.
- NEXT: compact; on #122's merge restart the dev branch from main and launch PR 1b slice 1 (polling + classifier, Opus) per the new builder rules.
- 2026-12-01 07:46: #122 merged by Ruben (9a40c0d). Dev branch restarted from main in /home/user/asf-119. PR 1b slice 1 (polling, classifier, verdicts, checklist marks, Q240) launched on Opus with the Q242 rules. Setup steps for Ruben written in chat: App webhook off, Upstash removal, asf-demo Actions access for private reusable workflow, portfolio caller + its variables/secrets (vars and secrets come from the caller repo), App Actions: write.
- 2026-12-01: Ruben parked the Jira/PR 2 questions (Q246–Q254, with the docs facts incl. Jira's per-step billing from 2026-12-03) in asf-demo#124. New grill branch: settings only in the factory repo, setup as simple as possible. Asked Q255 (plain settings → factory config), Q256 (only the secrets a repo uses, checked at run start), Q257 (team repo = App install + caller + config line). Facts: a called workflow gets only the caller's secrets/vars; user accounts have no shared Actions secrets; Free orgs' org secrets don't reach private repos; OIDC token in a reusable workflow carries job_workflow_ref. Both repos are private, user-owned. Next round: where secrets live (Q258–Q260).
- Ruben: Q255 yes (plain settings → factory config), Q258 yes (customers: org secrets set once), Q259 c (his repos: copy secrets by hand, no setup script), Q260 noted for later (OIDC + cloud secret store), Q261 yes (PR 1c after PR 1b, now without script). Asked why each secret is needed (Q256) and whether the App is still needed (Q257): answered in chat, re-asked. Ruben wants a showcase page later: all we build, by usability, setup, security.
- Slice 1 done: a9fbc54 (builder ~250k tokens) + review fixes 32eb9e4 (Sonnet fixer) + 093e0f1 (my fix of an order-flaky test). 228 tests, typecheck, lint green; pushed to the dev branch, no PR. Asked Ruben Q264 (redirect = the task's one restart), Q265 (answer where written; that place picks the task), Q266 (classifier no tools now, outside the checkout). Slice 2 builder launched (Opus): pkill as factory-agent, -wip branches, warm window, 90-min cap.
- Slice 2 aaf52d5 (Opus ~234k tokens, 235 tests) pushed. Review: HIGH, the runner ran git in the agent-writable checkout/home (planted .git/config filters → code as the runner with sudo, or token to another host); runner files in RUNNER_TEMP readable by the agent; ACL mask; failed -wip push loses work. Opus fixer launched: runner-private repo + files-only transfer, agent area outside runner home/RUNNER_TEMP (0700), honest -wip failure, user setup in one script + a CI isolation probe on ubuntu-latest. Known: tool server still runs as factory-agent until slice 3 (PR 1b can't merge before). Asked Q267 (hand-offs at settle), Q268 (retro deletes -wip).
- Slice 2 fixes 8e9b57b (Opus ~239k, 239 tests) pushed: runner-private clone, agent area /srv/factory-agent, home+RUNNER_TEMP 0700, CI agent-user probe job (only runs on a PR). Slice 3 launched (Opus): tool server as runner over localhost+bearer, one tool list, prepare_checkout, activeRun adapter, Sandcastle 0.14.2 resume, classifier no tools, bundle transfer (keeps history), Sandcastle git env hardening. Asked Q269 (draft PR 1b now for the real-runner probe), Q270 (factory:setup as factory-agent).
- Slice 3 edc15d8 (Opus ~381k, 254 tests, web build OK) pushed. Tool server as runner over 127.0.0.1 + bearer; one tool list with server-side refusals; prepare_checkout; activeRun via Actions API with github.token (no new secret; callers need the run-name line); Sandcastle 0.14.2 resume (1 iteration); classifier no tools; bundle transfer; hostGitEnv. Builder found + fixed a Sandcastle injection (checkout user.name into sh -c as the runner). Open: agent keeps a read-only git credential (lazy fetch); activeRun only current repo (Jira, #124). Sonnet reviewer running.
- Slice 3 review: HIGH, Sandcastle's git as the runner still runs agent-config filters/diff/pager/sshCommand → fix rule: all git in the agent checkout runs as factory-agent via a git shim on Sandcastle's PATH. Also: per-task bearer, bundle size cap + fsck, activeRun via a routed-subject job name incl. queued runs, resume by session-exists check. Opus fixer launched.
- Slice 3 fixes 54e3e04 (Opus ~250k, 267 tests, web build OK) pushed: git shim (all git in the agent checkout runs as factory-agent), per-task bearer, bundle cap + index-pack --strict, activeRun via routed-subject job name incl. queued, resume by session check. PR 1b code done apart from Ruben's open answers (Q264/Q265 built as recommended; Q267, Q268, Q270 not built). Not yet tried on a real runner: needs the draft PR (Q269). NEXT: Ruben's answers → small last round → draft/ready PR 1b → fresh full review → merge on OK.
- Ruben: yes to Q256–Q271. Draft PR asf-demo#125 open (subscribed). Showcase ticket asf-demo#126. #119 body has Q246–Q271. Sonnet builder doing Q267/Q268/Q270. Ruben proposes to drop the classifier and let plan (ticket) / comment response (PR) handle input during a run (answer directly or direct the flow): grill round Q272+. TODO: tracking page (Q263).
- eded17f (Q267 hand-offs at settle, Q268 retro deletes -wip, Q270 setup as factory-agent, atomic writeState) pushed; #125 CI all green (check, agent-user on a real runner, web). Ruben: Q279 yes but build in #125; Q280 yes (plan replaces comment response); Q272 without redirect-to-plan (direct_run: carry on/redirect implement/stop); Q273 plan may write; Q274–Q277, Q281–Q285 yes. Asked Q286 (plan writes only as a normal task, never next to a working implement). On yes: slice 4 (Opus) on #125.
- Q286 yes; slice 4 launched (Opus): plan replaces classifier + comment response.
- Tracking page (Q263): https://claude.ai/artifact/SwucrynfpC4eZ3VQzaWHzJ, source in the session scratchpad tracker/factory-tracker.html (re-create from this wiki if lost). Update after each grill round.
- Q290–Q294 yes: tracking page gets the flow diagram (four tasks), one card per task, a 'how to talk to the factory' sheet, per-run limits (token logging ticket filed), no decision log or code internals. Waiting on the fact-finding agent (tasks-map.md).
- Slice 4 373cc67 (Opus ~460k, 282 tests, all checks) pushed to #125. Four tasks; plan beside a task (own bearer, cp -a copy, direct_run); polling steps + rate guard. Builder kept re-notifying (stray background work), stopped it. Sonnet reviewer on 373cc67. Open for Ruben: Q299 (redirect_implement beside review), Q300 (leftover notes start plan).
- Slice 4 review: HIGH queued input dropped at a boundary; HIGH beside-plan input lost on error/timeout; MED bearers readable across the two agents (same OS user) → beside plan gets its own user factory-plan; MED Q283 only partly enforced; MED cp -a race → copy from runner's clone at the task's start commit. Opus fixer launched. Q299/Q300 still Ruben's (built as recommended).

## 2026-12-01 daily check (19:04 UTC)
- Failed runs in 24 h: CI on #125 at 14:05 (state-file race, fixed in eded17f); Factory events at 07:15 on #122 (route module missing on main before the merge, expected). No portfolio failures. No factory task runs at all: portfolio isn't connected yet (setup steps pending).
- Waiting on Ruben: setup steps after #122, tester token, portfolio PRs #112 and #97, #87 needs-human, Q299/Q300.
- Slice 4 fixer hit the 5-hour usage limit at the start (nothing written); resumed 19:04.
- Ruben: ensure /implement and /writing-for-agents were used in #125. Not guaranteed for slices 1–4 (builders worked test-first and skipped implement's code-review per Q243; writing-for-agents not required in my prompts). Plan: fixer now uses tdd + writing-for-agents; after it, a fresh writing-for-agents pass over all agent-facing files in the PR (runner/tasks/**, agent-skills.md), then a fresh agent runs the code-review skill on origin/main..HEAD vs #119. Builder prompts from now on name /implement and /writing-for-agents explicitly.
