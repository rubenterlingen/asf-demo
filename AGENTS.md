# AGENTS.md

This repo is the demo of ASF, the factory that works on other repos' tickets. Its language is in [`GLOSSARY.md`](GLOSSARY.md).

## Agent skills

### Ticket tracker

Tickets live in the GitHub Issues of the repo you're working in. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, except `ready-for-human`, which is `needs-human`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Updating skills

- Update from upstream with `HOME=$(pwd) npx skills@latest update -g -y`.
- Read the full diff of every updated `SKILL.md` and its files before committing, and say in the PR what changed in each skill's behaviour.
