# ASF

The language of ASF and the people who work with it.

## Language

When a term below isn't enough, read [`.claude/skills/software-factory/SKILL.md`](.claude/skills/software-factory/SKILL.md): it defines the general factory terms (task, trigger, run, runner, ticket tracker, ticket source, git host, orchestrator, observability platform). Add only ASF's own terms here.

### Product

**ASF**:
The Agentic Software Factory: agents that do a repository's tickets, with humans at the human gates.
_Avoid_: the bot

### Work

**Target repo**:
The repository whose tickets ASF works on. ASF itself runs elsewhere.
_Avoid_: client repo, host repo

**Agent file**:
Any file written for an agent to read: instructions, rules, skills, prompts, custom agents or commands, for any tool (such as `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/`), and the docs they point to. Every change to one is written with the `writing-for-agents` skill.
_Avoid_: prompt file, agent docs

**Agent token**:
The git credential a run's agent works with on the target repo: it only reads, never pushes, and writes nothing else. The agent commits; the run's end pushes the run's own branch.
_Avoid_: GH token, installation token (that is the App's full token, which only a run's begin and end hold)

**ASF tool set**:
The verbs a run's agent acts in, and its only route out: reading the conversation, a reply, a hand-off, writing the plan, opening a PR, a review, filing a ticket. A task gets only its own, and their rules hold whatever the agent says.
_Avoid_: the MCP server, the API, the outbox

**Warm session**:
The agent's session on a subject, which every run there resumes, with the target checked out beside it: it stays up 15 minutes after each input, and comes back on the next.
_Avoid_: sandbox (that is where it lives), container

**Pass**:
What a run's agent shows the ASF tool set: it names the run's target, subject, task and tools, and works only while that run is at work. A capability, not a secret.
_Avoid_: token, session key

**Hand-off**:
A run starting the next task on its ticket or PR, as triage starts a plan, or plan, on a go, starts implement: the run's own task label comes off, and the next task's goes on. After it, the run only replies.
_Avoid_: handover, delegation

**Subject**:
The ticket or PR a run works on.
_Avoid_: item, issue, target

**Ticket**:
A unit of work in the ticket tracker.
_Avoid_: issue, story, work order

**Default ticket tracker**:
The first of a target repo's ticket trackers in ASF's config: where the factory files a ticket that follows no other, as a retro ticket. ASF acts on every one of them.

**Conversation**:
A ticket's or PR's body with all its comments, reviews and review threads. "Thread" means a review thread only.
_Avoid_: discussion, history

**Grilling**:
Questioning before the work, in rounds: each round asks every decision that is ready to make, with a recommended answer, until the human and the agent share an understanding of what to build.
_Avoid_: refinement, interview, Q&A

**Plan**:
The section in a ticket that grilling produces: goal, acceptance criteria, out of scope and, where it helps, a visual.
_Avoid_: spec, refinement

**Plan task**:
The task that grills in the ticket tracker and writes the plan.

**Triage**:
The task that decides what a ticket or PR needs next, tells the people on it why, and starts it: a plan or an implementation for a ticket; a comment response, a review, both or nothing for a PR.
_Avoid_: diagnose

**Review**:
The task that checks a PR against its repo's standards and its ticket's plan, and leaves its findings for a human to act on. A human's review of a PR is human input.
_Avoid_: code check, audit

**Human gate**:
A point where work stops until a human approves it: the plan before implementation, and the PR before merge.
_Avoid_: approval step, checkpoint

**Reply**:
The factory's comment, review summary or thread reply that ends a run on a ticket or PR: the agent's answer, or a short line saying the run finished or couldn't. Its hidden tag is how the factory remembers what it has handled there; a review's reply handles no input.
_Avoid_: status update, response, status comment, intro comment

**Working comment**:
The factory's short comment that it has started on something, posted where the input is: on the ticket or PR, or in a review thread. It stays until the run's work ends, and the reply follows as its own comment.
_Avoid_: placeholder, status comment

**Human input**:
A comment, review or edit to a ticket or PR by someone allowed to direct the factory there; never the factory's own words. Without it, the factory runs only a few times on a ticket before it stops and waits.
_Avoid_: user input, feedback

**Router**:
The part of ASF that takes every event from a target repo and either starts the right task or ignores the event, one event at a time per ticket or PR.
_Avoid_: dispatcher

**Chain guard**:
The limit on how often the factory runs on a subject without human input, or on a PR a human's push, in between. Retries count. When it trips, the subject waits for a human.
_Avoid_: loop guard, run limit

**Retry**:
A new run of the same task that the factory starts itself when a run fails or runs out of time, until the chain guard stops it. Only the last one replies.
_Avoid_: re-run (a re-run is started by hand on Actions)

**Comment response**:
The task that answers human input on a ticket or PR.
_Avoid_: reply task

**Webhook receiver**:
The endpoint where GitHub sends the App's events, and Jira its webhook's, which answers at once and then routes each event.
_Avoid_: webhook server, listener

**Canary**:
The daily run that proves the factory works end to end, from a real webhook to its reply, on a ticket of its own.

**Live test**:
A run, weekly and by hand, in which a test account goes through whole conversations with the factory on its own repo, and checks their shape.
_Avoid_: e2e test, smoke test

**Interruptible task**:
A task whose newer run replaces the one in progress: new human input restarts it, or for a review a new push. Input for a task that isn't interruptible waits until its run ends.

**Retro**:
Looking back at agent sessions or PRs to turn recurring mistakes and review comments into coding rules, glossary terms or automated checks, so each comment is made only once. Done by hand, per closed PR by the retro task, or weekly.
_Avoid_: retrospective, post-mortem

**Retro ticket**:
A ticket a retro files with one proposal: in the target repo's default ticket tracker for a change there, in ASF's own repo for the factory. Later retros that find the same thing add a link to it, so how often it comes up shows how much it matters.

**Retro PR**:
The PR a retro opens with the changes it could make itself; it closes their retro tickets. It never gets a retro of its own.

### People

**Product owner**:
Someone who files, grills and approves tickets, and gives feedback on the factory's PRs and their previews.
_Avoid_: PO, stakeholder, requester

**Developer**:
Someone who reviews and merges the factory's PRs: the last human gate.
_Avoid_: engineer, maintainer
