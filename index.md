# Factory (ASF) chief-of-staff wiki

Memory of the chief-of-staff session for ASF (`rubenterlingen/asf-demo`). Every claim is dated; claims about code cite a commit. Newer claims supersede older ones; old ones stay, marked superseded.

`web/vercel.json` stops Vercel building this branch (2026-11-20): the project's Root Directory is `web/`.

## Goal and ways of working
- [goal](goal.md): the long-running goal and where it's tracked.
- [working-agreements](working-agreements.md): how this session runs work, schedules and retros.
- [preferences](preferences.md): how Ruben likes to work with agents.
- [open-threads](open-threads.md): what's in flight or waiting.
- [open-threads-archive](open-threads-archive.md): the dated log up to 2026-11-26.

## Subsystems
- [subsystem-run-base](subsystem-run-base.md): begin, run, end; replies and the working comment.
- [subsystem-router](subsystem-router.md): routing in the receiver, runs at work, chain guard.
- [subsystem-tasks](subsystem-tasks.md): implement, plan, comment response, review, retro, smoke.
- [subsystem-receiver](subsystem-receiver.md): the webhook receiver on Vercel.

## Measurements
- [timings](timings.md): where the time goes from a comment to the working comment and the reply.

## Specs
- [spec-pr35-round2](spec-pr35-round2.md): no marker, subject 👀, triage, no Agree box (👀 later dropped, #41).
- [spec-pr-review](spec-pr-review.md): review task (#6) and triage on PRs.

## Decisions
- [decision-kit-pivot](decision-kit-pivot.md): the kit on the customer CI, platform mode first, one run per subject, Jira via workflow_dispatch, rename to factory (2026-11-27). Current direction.
- [decision-warm-session](decision-warm-session.md): a warm session per subject, all on Vercel (#80, 2026-11-26). Parked.
- [decision-tool-set](decision-tool-set.md): the tool set (#79, now the factory tools) design and security rules (2026-11-24).
- [decision-labels-and-handoff](decision-labels-and-handoff.md): `agent`, `agent:plan`, `agent:implement`, hand-off by label.
- [decision-agree-box](decision-agree-box.md): answering a round with one click.
- [decision-pr-comment-kinds](decision-pr-comment-kinds.md): answer, small change, implement or plan.
- [decision-layout](decision-layout.md): `lib/`, `runner/`, `web/`.
- [decision-copilot](decision-copilot.md): Copilot CLI as the agent; since #175 (2026-12-05) Claude Code is the default again, Copilot optional.
- [decision-status-comment](decision-status-comment.md): the agent's voice, at the bottom, no run link. Superseded by [decision-intro-comment](decision-intro-comment.md).
- [decision-intro-comment](decision-intro-comment.md): intro comment, 👀 while working, a reply per run.
- [decision-retro-per-pr](decision-retro-per-pr.md): retro per closed PR (#7), no demos in ASF (#8 closed).
- [decision-speed-routing](decision-speed-routing.md): route in the receiver, Redis lock, no 👀 (#39, #40); 👀 on the run's input back with #182 (2026-12-06).
- [decision-dogfood](decision-dogfood.md): asf-demo as target, canary (#46), guardrails later (#45).
- [decision-live-test](decision-live-test.md): scripted live test with asf-tester (#61).

## Traps
- [traps-github](traps-github.md): GitHub behaviours that cost us time.
- [traps-vercel-next](traps-vercel-next.md): Vercel and Next.js behaviours.

## Retros
- [retro-2026-11-20-skills-install](retro-2026-11-20-skills-install.md): the skills install subagent.

## Research
- [research-orchestrator-hosting](research-orchestrator-hosting.md): host and sandbox options for #80 (2026-11-24).
- [research-test-audit-2026-11-24](research-test-audit-2026-11-24.md): test/ audit for cuts (~610 lines now, ~3.2k goes with router/outbox).
- [research-foundry](research-foundry-2026-11-27.md): what Microsoft Foundry offers ASF (models, BYOK, Entra auth, Agent Service, evals), 2026-11-27.
- [research-ghaw-2026-11-30](research-ghaw-2026-11-30.md): GitHub Agentic Workflows, AWF standalone, a self-hosted factory article; what to borrow.
