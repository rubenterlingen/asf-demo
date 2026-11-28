# The agent talks to the ticket tracker only through the factory tools

A target repo's tickets may live in GitHub Issues or in Jira (#87), so the factory talks to the ticket tracker through one interface, `lib/tracker.ts`. The agent reaches it only through the factory tools (#79; then called the ASF tool set), `lib/tools/`: an MCP server over stdio that Begin sets up for the run, built on that interface and holding the tokens, whose tools are the glossary's verbs. The agent holds no token that writes to the tracker or the git host, so its prompts stay the same for every tracker, and the rules (which task may do what, secrets, mentions, the human gates) live in code, not in the prompts.

## Considered Options

- **An outbox the run's end posts** (`.asf/` in the checkout), which this ADR first chose: it needed nothing beside the agent's CLI, but a write landed only after the agent stopped, every rule had to be re-checked at the end, and the agent couldn't learn a ticket's reference until it was filed. Deleted in #79.
- **The agent with `gh`, or Atlassian's CLI on Jira**: every prompt would need its tracker's commands, and the agent would hold a token that a hostile target repo can steer it to use (ADR 0001).

## Consequences

- A tool acts when it is called: a reply stands also when the run fails after it, and a retro's ticket is filed before its PR names it. The push stays at hand-back: the agent commits, and End pushes the run's branch and opens the PR the agent staged.
- On Actions the server runs as the agent's user, so the agent can read the server's tokens in `/proc`, Jira's among them, until the sandbox (#74). The server's GitHub token has Issues and Pull requests write, the CI results and Contents read, and never Contents write, and every write, and End's push, is scanned for the run's secrets.
- The task's tool list in `lib/tasks.ts` is its permission: what isn't there, the server neither offers nor does.
- A retry's Begin carries its earlier tries' journal of writes on, so the tools refuse an exact repeat, and its prompt says what was done.
- On GitHub a PR's comments and labels are its issue's, so a reply on a PR goes through the GitHub Issues tracker too, and one in a review thread through the git host.
- A retro's server alone gets a token for asf-demo, which only files issues there; a target run reads none of asf-demo's tickets, so Begin puts only the target's open retro tickets in the retro's inputs, and another agent or a person prunes the factory's.
- Triage's hand-off starts nothing when a task label went on meanwhile (`labelsUnless` in `lib/tasks.ts`). Every ticket read in `lib` goes through the interface; a retro reads more of a ticket than `read` returns, through `readHistory`.
- A ticket's key is an opaque string, as Jira's `PAY-123`; in GitHub Issues it is the issue's number. The whole factory knows a subject by its key, which also says which ticket tracker holds it (`lib/trackers.ts`).
