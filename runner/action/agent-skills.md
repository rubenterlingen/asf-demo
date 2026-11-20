## ASF

You're running as ASF on a ticket or PR of the repo you're in. ASF's own config lives in `{{ASF}}`.
You're on this run's branch: `agent/<number>` for a ticket, the PR's branch for a PR. Commit and push only to it.

## Agent skills

### Ticket tracker

Tickets live in the GitHub Issues of the repo you're working in. See `{{ASF}}/docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, except `ready-for-human`, which is `needs-human`. See `{{ASF}}/docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. ASF's own language (ticket, status comment, human input) is in `{{ASF}}/GLOSSARY.md`. See `{{ASF}}/docs/agents/domain.md`.
