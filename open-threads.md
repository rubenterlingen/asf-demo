# Open threads

As of 2026-11-20 21:45 UTC:

- asf-demo PR #30 (status comment voice, asf-demo#29): merged on 2026-11-20 (supersedes "awaits merge").
- Skills PR (`chief-of-staff`, `to-spec`, `to-tickets`, `implement-spec` via `npx skills add`) waits for #30, because one code branch is available. On 2026-11-20 22:00 UTC #30 merged; a subagent opened asf-demo PR #31 (`npx skills add mattpocock/skills`, pinned at `abeeaf9`), awaiting merge. Superseded 2026-11-21: #31 merged (45d8c39).
- 2026-11-21: Vercel failed building the wiki branch. Wiki fix pushed (b896bbd's parent 9e74e60); asf-demo PR #32 (`deploymentEnabled` `{"**": false, "main": true}`) awaits merge. Ruben to confirm the wiki branch's latest commit shows no Vercel build; fallback: Ignored Build Step "Only build production".
- portfolio#87: plan's first round posted on 2026-11-20 21:20 (on Copilot, Opus); waiting for Ruben. Its title and body are about article navigation, its comments about a "Hello world" demo (PR portfolio#97).
- Copilot cost: `ASF_COPILOT_MODEL=claude-opus-5.5` uses premium requests fast; Sonnet or `auto` is the fallback. See [decision-copilot](decision-copilot.md).
- Roadmap tickets not started: review (asf-demo#6, Copilot code review recommended on 2026-11-20), retro per PR (#7), Playwright recording (#8), lint ratchet (#9), weekly retro (#10), prototype task (#12), board triggers (#13).
- The chain guard counts a ticket and its PR separately (accepted on 2026-11-20, asf-demo#23 out of scope).
- On 2026-11-20 Ruben removed `ASF_APP_PRIVATE_KEY`, `ASF_APP_CLIENT_ID`, `ASF_REPO` from portfolio's Actions settings: done.
- 2026-11-21: speed round agreed (drop 🚀, keep 👀; faster receiver + timing log; smaller cached install; Begin before install; keep the router; one subagent PR after #32). See [timings](timings.md).
- 2026-11-21: Ruben wants to replace the router with ASF's own queue at some point. Not designed yet.
- 2026-11-21: Ruben wants Sonnet instead of Opus (cheaper).
- 2026-11-21: speed work built on local branch `speed` (f0a4ce4, c38732a, 16d1572, d4f8b0d; 55 tests pass), not pushed: waits for PR #32 to merge, then goes to `claude/jolly-davinci-nl2ki6` as one PR. Not asked for but added: `Server-Timing` header, agent CLIs as npm workspaces (`runner/agents/*`), musl binaries deleted. Needs a real run: cache hit, 👀 latency, `installation.id` in payloads, actionlint.
- 2026-11-21: #32 merged (0287e72). Speed work is asf-demo PR #34 (head 450411e), after a separate two-axis review from this session; fixes in 450411e. Needs a real run: cache hit, workspace install, 👀 latency on Vercel (read the log line or Server-Timing), actionlint.
- 2026-11-21: #34 merged (ba75bf4); real comment → reply 63 s. Intro comment / 👀 while working / reply per run is asf-demo PR #35 (79ac42d), two-axis reviewed from this session, findings fixed. Needs a real run: removeReaction, timeout = cancelled, agents adding `<!-- asf-reply <runId> -->`.
- 2026-11-21: PR #35 now holds rounds 2–4 (head 870fb13, 97 tests): replies with hidden tags instead of a marker, working comment, 👀 while working, triage, first-person fallbacks. Awaits Ruben's review/merge, then a real run on portfolio#87 and a ticket created with `agent`. Next: PR B = #6 review task + triage on PRs.
- Retro candidate: the round-2 builder subagent (many review findings across 3 rounds).
- 2026-11-21 daily check: no failed runs in 24 h (only cancels from new input on #87 at 21:16, by design); CI green on #35. Waiting on Ruben: asf-demo #35, portfolio PR #97 (since 2026-11-20), portfolio#87 needs-human (plan round 3).
- 2026-11-21: #35 merged (1f9e5ed). PR B = asf-demo PR #37 (head 0068089, 144 tests, 13 conversation snapshots): review task, triage on PRs, quiet retries, push resets guard. Before first use: create `agent:review` label in portfolio, App needs Pull requests: write + Metadata: read + pull_request synchronize. Retro ticket #36 (retries). Retro candidate: the review builder (2 review rounds, many findings each).
- 2026-11-21: #37 merged (8f9c731). #8 closed into #7; #7 grilled and rewritten (see [decision-retro-per-pr](decision-retro-per-pr.md)). #7 building in a subagent on `claude/jolly-davinci-nl2ki6` from 8f9c731. Ruben still to do for #37: `agent:review` label in portfolio, App Pull requests: write, pull_request synchronize; then live checks (triage on an `agent`-only ticket, review on an ASF PR, #87's legacy status comment).
