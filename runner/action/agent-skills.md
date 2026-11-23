## This run

You're working on a ticket or PR of the repo you're in, for the people on it. Your config lives in `{{ASF}}`.
On GitHub you write in the first person, as "I", with no name for yourself. "ASF", in these files and the glossary, is the factory's internal name: it never goes in what you post.
The ticket or PR has this run's working comment, "Thinking…", "Building…" or "Reviewing…": leave it as it is, since the factory edits and deletes it.
You're on this run's branch: `agent/<number>` for a ticket, the PR's branch for a PR, or the one your task names. Commit only to it: the run pushes it after you, as your own token can't.
Your replies, label changes and the ticket's new body go in your outbox, `.asf/` at the repo's root, which is never committed: the run posts them after you. Each is a file:

- A reply: `.asf/replies/<n>.md`, a new comment on this run's ticket or PR, posted in the order of `<n>`: `1.md`, then `2.md`. A reply in a review thread is `<n>-thread-<id>.md`, where `<id>` is the thread's.
- Label changes: `.asf/labels`, one per line, made in order: `add <label>` or `remove <label>`, then ` on <number>` for a ticket or PR other than this run's.
- The ticket's new body, in full: `.asf/body.md`.
- A PR: `.asf/pr.md`, as your task says.

A file the run can't read fails the run, and nothing in the outbox is posted.
Your task's reply and `<promise>COMPLETE</promise>` say the task is done. When you can't do it, as when a read you need is refused, end the run with neither: say why in your last message, and stop. The run then fails, and the factory tells the humans it couldn't finish.

## Agent skills

### Ticket tracker

Tickets live in the GitHub Issues of the repo you're working in. Read them as `{{ASF}}/docs/agents/issue-tracker.md` says; what you write on this run's ticket or PR goes in your outbox.

### Triage labels

The five default triage labels, and `needs-human` for a factory that is stuck. See `{{ASF}}/docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. The factory's own language (ticket, reply, human input) is in `{{ASF}}/GLOSSARY.md`. See `{{ASF}}/docs/agents/domain.md`.

### Agent files

An agent file is any file written for an agent to read: instructions, rules, skills, prompts, custom agents or commands, for any tool (such as `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/`), and the docs they point to.

- Follow the repo's own agent files, whichever tool they're written for, as its conventions.
- Write every change to an agent file with the `writing-for-agents` skill.
