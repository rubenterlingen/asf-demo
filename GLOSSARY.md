# The factory

The language of the factory and the people who work with it.

## Language

When a term below isn't enough, read [`.claude/skills/software-factory/SKILL.md`](.claude/skills/software-factory/SKILL.md): it defines the general factory terms (task, trigger, run, runner, ticket tracker, ticket source, git host, orchestrator, observability platform). Add only the factory's own terms here.

### Product

**Factory**:
The Agentic Software Factory: agents that do a repository's tickets, with humans at the human gates.
_Avoid_: the bot, ASF (its old name)

### Work

**Target repo**:
The repository whose tickets the factory works on. The factory itself runs elsewhere.
_Avoid_: client repo, host repo

**Agent file**:
Any file written for an agent to read: instructions, rules, skills, prompts, custom agents or commands, for any tool (such as `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/`), and the docs they point to. Every change to one is written with the `writing-for-agents` skill.
_Avoid_: prompt file, agent docs

**Agent token**:
The git credential a run's agent works with on the target repo: it only reads, never pushes, and writes nothing else. The agent commits; the run's end pushes the run's own branch.
_Avoid_: GH token, installation token (that is the App's full token, which only a run's begin and end hold)

**Factory tools**:
The verbs a run's agent acts in, and its only route out: reading the conversation, a reply, a hand-off, directing the run, writing the plan, opening a PR, a review, filing a ticket, preparing the checkout. A run lists the same tools for all its tasks; their rules, keyed to the task at work, hold whatever the agent says. The runner serves them as itself, never as the agent user, and the agent reaches them with the run's bearer alone: their tokens stay in the runner's process.
_Avoid_: the MCP server, the API, the outbox, the ASF tool set (their old name)

**Run**:
One go of the factory on one subject: one or more tasks, one after the other, until a task ends without a hand-off or a limit stops it. One run at a time works on a subject.
_Avoid_: phase, job, session

**Hand-off**:
A task naming the task that comes next, which moves the run on to it in the same run, as plan, on a go, moves on to implement. A hand-off to a task on another subject starts that subject's own run.
_Avoid_: handover, delegation

**Run limit**:
A bound on one run: no task finishes twice on a subject, but for one review-fix round; each task restarts at most once, after a plan stopped it or redirected implement; no task starts past the run's hour; and nothing of the run, its warm window included, goes past the job's 90 minutes. A run that reaches one stops at the next task boundary and waits for a human. New input at a task boundary or in the warm window counts the first two afresh.
_Avoid_: chain guard, loop guard

**Plan beside a task**:
The plan that a person's entry starts while implement or review works, one at a time per run: it answers, and directs the run with `direct_run`: carry on (with a note the next task picks up), redirect implement (implement stops, its work goes to the WIP branch, and it starts again with the instruction) or stop (the task stops, and the run's work ends). At most 10 minutes, which count toward the run; one that times out, fails or doesn't direct carries on. It works in a throwaway copy of the checkout, with its own bearer, and its writes are a reply, the plan and its direction. It thinks on the same model and effort as plan.
_Avoid_: classifier, verdict, interrupt, triage

**WIP branch**:
`agent/<key>-wip`, where a stopped task's work goes: its commits, and a WIP commit of what it left uncommitted, on the run's own branch, never on that branch. The stop's reply, or the next task's prompt, names it; a later task can carry on from it. When the push fails, the work stays in the runner's clone until the job ends, and the reply says it couldn't push it, and why.
_Avoid_: stash, scratch branch

**Needs-human**:
The label `needs-human` on a ticket or PR whose turn it is a human's: the factory is stuck (a failure or a limit), or a run ended with a question for a human unanswered (a grilling round, a plan awaiting a go, a review awaiting a reply). Any human input, or a human's push to a PR, takes it off; it drives no task. While it's on, the App's own events there are ignored. The retro signal for it counts only the stuck case, not a question.
_Avoid_: waiting-for-human

**Warm window**:
The minutes a run keeps listening after a normal end, a stop or a limit's `needs-human` (`FACTORY_LISTEN_MINUTES`, 10 by default, 0 for none), with `agent:working` off and no working comment. New input there starts the run's next task in the same job, and the window starts again after it; the same task again carries on its agent's session, a different one starts afresh. Never after a failure.
_Avoid_: grace period, idle time

**Agent user**:
The OS user a run's agent runs as on a runner, `factory-agent`: no sudo, and none of the runner's tokens. It works in the agent's folder, outside the runner's home and RUNNER_TEMP, which only the runner can read; the runner shares the checkout and the agent's files there with it, and after each task ends every process it has. A plan beside a working task runs as another, `factory-plan`, in a folder of its own.
_Avoid_: running git in the agent's checkout as the runner.

**Setup**:
The target repo's own `factory:setup` script, run as the agent user, `factory-agent`, at most once per job: before implement's agent, and when plan or a retro calls `prepare_checkout`, as it will change code. Review and a plan beside a task never get it.
_Avoid_: install step

**Runner's clone**:
The runner's own clone of the target repo, in RUNNER_TEMP, which the agent can't reach, with no git config but its own. The agent's checkout is a copy of it; after a task the runner fetches the agent's commits there from a bundle the agent's own git writes, scans them and pushes them from there.
_Avoid_: sandbox (that is the stronger isolation the factory doesn't use)

**Subject**:
The ticket or PR a run works on.
_Avoid_: item, issue, target

**Ticket**:
A unit of work in the ticket tracker.
_Avoid_: issue, story, work order

**Default ticket tracker**:
The first of a target repo's ticket trackers in the factory's config: where the factory files a ticket that follows no other, as a retro ticket. The factory acts on every one of them.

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
The task that hears every human input on a ticket or a PR, answers, plans and decides what runs; it may write, never next to a working task. On a ticket it grills and writes the plan; on a PR whose branch isn't the factory's, it only answers.

**Review**:
The task that checks a PR against its repo's standards and its ticket's plan, and leaves its findings for a human to act on. A finding whose fix is checked and a few lines in one place carries it as a one-click GitHub suggestion; applying one is a human commit, so review runs again. A human's review of a PR is human input.
_Avoid_: code check, audit

**Human gate**:
A point where work stops until a human approves it: the plan before implementation, and the PR before merge.
_Avoid_: approval step, checkpoint

**Reply**:
The factory's comment, review summary or thread reply that ends a task: the agent's answer, or a short line saying the task finished or the run couldn't. Its hidden tag is how the factory remembers what it has handled there; a review's reply handles no input.
_Avoid_: status update, response, status comment, intro comment

**Working comment**:
The factory's one comment per run that it is at work on the subject, with a checklist of the run's tasks, each done, stopped or failed, and a line per decision of a plan beside a task. It goes when the run ends, and the replies are comments of their own.
_Avoid_: placeholder, status comment

**Human input**:
A comment, review or edit to a ticket or PR by someone allowed to direct the factory there; never the factory's own words.
_Avoid_: user input, feedback

**Trigger**:
Whatever starts a run: a GitHub event, a Jira event the webhook receiver passes on, or the factory itself, as for a retry. It only names the subject to look at.
_Avoid_: event (GitHub's own event is one kind of trigger)

**Queue**:
Where a subject's runs wait, one at work at a time: a ticket and its PRs share one. GitHub keeps one run waiting per queue, the newest, and cancels the one it replaces before it does anything; what that run was for waits on as a pending mark, which the run that replaced it does.
_Avoid_: concurrency group, lock

**Intake**:
The first, light step of every trigger, outside the queue: it drops a trigger that starts nothing (the App's own, a visitor's, a label only the factory sets) and writes a pending mark for the rest, before the run that waits in the queue follows. It decides no work.
_Avoid_: pre-filter, gate

**Pending mark**:
A trigger's ask of a queue, kept outside any run: the subject, the trigger, the try it asks for, and for a hand-off the App's comment that holds its task and instruction. A mark is a pointer, not authority: anyone who may push can write one, so the router reads back from the tracker what it claims, and deletes one whose claim doesn't hold. The factory writes one for every run it starts itself, as a retry or a hand-off. A mark goes only once its work is done, or handed on as a new mark; one that asks for nothing goes at the next routing, and a director's stop or cancel clears the stopped work's. Tries count per subject.
_Avoid_: pending trigger, job, ticket in the queue

**Router**:
The routing step at the start of each run: it reads every subject in the queue the run waited in, and every pending mark there, and picks the run's first task, on whichever subject asks for one, or ends the run. A rejected trigger only leaves its own input unanswered; a mark for a subject in another queue moves there, and a run starts there.
_Avoid_: dispatcher

**Sweep**:
The check every 30 minutes that picks up what no run took: a queue whose pending marks waited a quarter of an hour with no run there gets one, and an `agent:working` left with no run in its subject's queue comes off. Each pickup is a try of its subject: after the last, the subject gets the last failure's reply and `needs-human`, and its marks go.
_Avoid_: janitor, cron, reaper

**Retry**:
A new try of a run that failed, which the factory starts itself and which carries on from the first task not done, up to three tries per subject. Only the last one says it couldn't finish. A run cancelled by a person gets none; any other stop, before its tasks too, or the job's timeout, is a failed try, and a job killed without its end is one when the sweep picks up its marks.
_Avoid_: re-run (a re-run is started by hand on Actions)

**Webhook receiver**:
The endpoint where Jira sends its webhook's events, which answers at once and then starts a run for each, as its trigger.
_Avoid_: webhook server, listener

**Live test**:
A check, weekly and by hand, in which a test account goes through whole conversations with the factory on its own repo, and checks their shape: the factory's end-to-end smoke test.
_Avoid_: e2e test, smoke test, canary

**Retro**:
Looking back at agent sessions or PRs to turn recurring mistakes and review comments into coding rules, glossary terms or automated checks, so each comment is made only once. Done by hand, per closed PR by the retro task, or weekly.
_Avoid_: retrospective, post-mortem

**Run log read**:
`read_run_log`: a retro reads the logs of the runs on its PR and the tickets it closes, downloaded up front; a plan on a ticket downloads one log per call, of a run whose reply is on the ticket or on its factory PRs, and no other. Read-only. The log's lines are stamped, so a run's time splits by phase from it.

**Retro ticket**:
A ticket a retro files with one proposal: in the target repo's default ticket tracker for a change there, in the factory's own repo for a change to the factory. Later retros that find the same thing add a link to it, so how often it comes up shows how much it matters.

**Retro PR**:
The PR a retro opens with the changes it could make itself; it closes their retro tickets. It never gets a retro of its own.

### People

**Product owner**:
Someone who files, grills and approves tickets, and gives feedback on the factory's PRs and their previews.
_Avoid_: PO, stakeholder, requester

**Developer**:
Someone who reviews and merges the factory's PRs: the last human gate.
_Avoid_: engineer, maintainer
