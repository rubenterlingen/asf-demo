# Labels and hand-off

On 2026-11-20 Ruben decided:
- `agent` brings ASF into a ticket's conversation via comment response; `agent:plan` starts plan and routes the ticket's input to plan; `agent:implement` starts implement.
- Comment response hands off by adding `agent:plan` / `agent:implement` (on a PR: on its ticket, after clearing `needs-human`, removing and re-adding the label).
- Rejected: @-mentioning the App (GitHub doesn't autocomplete Apps), a separate `agent:respond`.
See [subsystem-tasks](subsystem-tasks.md).
