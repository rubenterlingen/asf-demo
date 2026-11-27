# AGENTS.md

This repo is the demo of ASF, the factory that works on other repos' tickets. Its language is in [`GLOSSARY.md`](GLOSSARY.md).

## Layout

- `lib/`: all logic, shared by both sides below.
- `runner/`: what runs on Actions runners: the composite action, the entry points in `bin/`, `run.ts`, the task prompts in `tasks/`, and each agent's CLI as an npm workspace in `agents/`, so a run installs only its own agent. Entry points and YAML only wire `lib/` up. `bin/` runs before the install, or after a failed one, so what it imports uses Node's own modules.
- `web/`: the webhook receiver and the asf function, a Next.js app on Vercel with its own `package.json`. Its routes only call `lib/receiver.ts` and hand the routing to `after()`, so everything they import from `lib/` uses Node's own modules: Redis too goes through `fetch` (`lib/lock.ts`). The one package lib uses, the Vercel Sandbox SDK, `web/config.ts` passes in.
- `.github/workflows/`: one workflow per task on Actions, plus `ci.yml`; a task on the sandbox route (`sandbox` in `lib/tasks.ts`) has none, and its prompt is in `lib/prompts.ts`. GitHub only reads workflows from here. The router has no workflow: the receiver and a run's end call `lib/router.ts` in process.
- `test/`: integration tests against `test/support/fake-github.ts`, `test/support/fake-redis.ts` and `test/support/fake-sandbox.ts`. They run the runner's entry points as processes, and call `lib/receiver.ts` and the router in process.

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
