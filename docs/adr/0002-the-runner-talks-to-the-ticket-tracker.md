# The runner, not the agent, talks to the ticket tracker

A target repo's tickets may live in GitHub Issues or in Jira (#87), so the factory talks to the ticket tracker through one interface, `lib/tracker.ts`, and only the runner does: Begin reads the ticket, and End posts the replies, the label changes and the ticket's new body that the agent wrote to its outbox, `.asf/` in the checkout, as it already posts the PR from `.asf/pr.md`. The agent holds no token that writes to the tracker, so its prompts stay the same for every tracker, a tracker's credential never reaches the agent, and #79's tool set can later go on the same interface.

## Considered Options

- **A tool set for the tracker now, as MCP tools the runner serves**: the agent would call them, and the runner would hold the token. That's where #79 goes, but it needs a server beside each agent CLI; files need nothing new, and End already posts from one.
- **The agent with Atlassian's CLI on Jira**: every prompt would need its tracker's commands, and the agent would hold a Jira token, which a hostile target repo can steer it to use (ADR 0001).

## Consequences

- A run's reply lands when its End runs, seconds after the agent stops, rather than while it works. End posts the outbox before anything else, whatever the run's result, so a reply still stands when the run fails after it; an outbox End can't read fails the run, and none of it is posted.
- End posts in the order the prompts used to: the body, the label changes, then the replies, as a reply ends the run; triage's reply goes before its labels, as a label starts the next task (`repliesFirst` in `lib/tasks.ts`).
- On GitHub a PR's comments and labels are its issue's, so End posts on a PR through the GitHub Issues tracker too, and a reply in a review thread through the git host.
- Two writes stay with the agent for now: the review posts its own review, with Pull requests: write, and a retro files its own retro tickets, with Issues: write, as its retro PR closes the tickets it files.
- A ticket's key is an opaque string, as Jira's `PAY-123`; in GitHub Issues it is the issue's number. The rest of the factory still knows subjects by their number.
