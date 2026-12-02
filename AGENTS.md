# AGENTS.md

This repo is the demo of the factory, which works on other repos' tickets. Its language is in [`GLOSSARY.md`](GLOSSARY.md).

## Layout

- `lib/`: all logic, shared by both sides below.
- `runner/`: what runs on Actions runners: the composite action, the entry points in `bin/`, `run.ts`, the task prompts in `tasks/`, and each agent's CLI as an npm workspace in `agents/`, so a run installs only its own agent. Entry points and YAML only wire `lib/` up. `bin/` runs before the install, or after a failed one, so what it imports uses Node's own modules.
- The core stays host-agnostic: the router, the runner (`lib/runner.ts`, `lib/runs.ts`), the tools and the trackers know nothing of Actions. What only the host does (its environment, starting a run) is in `lib/env.ts` and the entry points.
- `web/`: the webhook receiver, for Jira alone: a Next.js app on Vercel with its own `package.json`. Its route only calls `lib/receiver.ts`, which starts a run per event, so everything it imports from `lib/` uses Node's own modules.
- `.github/workflows/`: `factory.yml`, the reusable workflow that runs the factory on one subject; `factory-events.yml`, asf-demo's own caller, as a team repo's; `live-test.yml` and `ci.yml`. GitHub only reads workflows from here. A change to `runner/action/action.yml` works with `factory.yml` as it is on `main`: a new input has a default, and a dropped one stays declared until `factory.yml` stops passing it. The workflow edit comes after the change merges (`test/action-inputs.test.ts`).
- `test/`: integration tests against `test/support/fake-github.ts` and `test/support/fake-jira.ts`. They run the runner's entry points as processes, and call the router and `lib/receiver.ts` in process. Their fake `sudo` doesn't switch users, so what `factory-agent` or `factory-plan` can read or write shows only in the `agent-user` job of `.github/workflows/ci.yml`: a change to `lib/agent-user.ts`, or to what a run shares with the agent, extends that job's probe.

## Agent skills

### Ticket tracker

Tickets live in the GitHub Issues of the repo you're working in. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, and `needs-human` for a factory that is stuck. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Updating skills

- Update from upstream with `HOME=$(pwd) npx skills@latest update -g -y`.
- Read the full diff of every updated `SKILL.md` and its files before committing, and say in the PR what changed in each skill's behaviour.
