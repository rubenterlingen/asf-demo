# Factory demo

A demo of the factory: agents that pick up a repository's tickets, open PRs and answer comments,
while humans approve plans and merge.

It runs on the customer's own GitHub Actions, with no hosting: asf-demo is the central factory
repo, with the reusable workflow `factory.yml`, and each team repo calls it with a few lines (see
[Team repos](#team-repos)). `rubenterlingen/portfolio` is the first team repo.

## The GitHub App

The App's repository permissions, on the team repos and on asf-demo:

- Contents: write: the runner pushes the run's branch, and intake, the end and the sweep write and
  delete the pending marks, refs under `refs/factory/pending/`.
- Issues: write: comments, working comments and labels on tickets and PRs.
- Pull requests: write: opens PRs, and posts the review task's reviews.
- Metadata: read: who may direct the factory, and who last pushed to a PR's branch.
- Checks: read and Commit statuses: read, on the target repo: the CI results a retro reads.
- Actions: write: a run starts its own next try, or another subject's run, with
  `workflow_dispatch`, and the Jira receiver starts runs in asf-demo.

Begin, the runner and the end work with the App's full token. A run's agent gets a git credential that only reads
the target repo (Contents: read), so it can't push, and no other token: no `GH_TOKEN`.

The agent's only route out is the run's factory tools (`lib/tools/`): an MCP server named `factory`
that the runner starts once per run, as itself and never as the agent's user, over HTTP on
127.0.0.1 at a port the OS picks, and stops as the run ends. The agent's MCP config holds only its
URL and a random bearer of the run's, which unlocks this run's tools and nothing else: no token is
anywhere the agent can read. Claude Code gets it with `--mcp-config` and Copilot CLI with
`--additional-mcp-config`, with Copilot's own built-in servers off (`--disable-builtin-mcps`); each
CLI's flags live in `lib/agent.ts` alone. The target repo's own MCP servers still load; one it
names `factory` loses to the factory's own. Each task's tools get a token of their own in the
runner's process, with Issues and Pull requests write, the CI results read and Contents read
(GraphQL shows a commit only with it), never Contents write; a retro's also get one that only
files issues in asf-demo. A run has one tool list for all its tasks, and the rules, keyed to the
task at work, live in the server's code: review alone submits a review, plan alone writes the
plan, a task whose commits go in a PR alone stages one, a retro alone files retro tickets and reads
run logs, review never prepares the checkout, and a plan beside a working task alone directs the
run, and writes only replies, the plan and that direction; every call goes in the run log;
a write that holds one of the run's secrets or a token's shape is refused and fails the run; an
exact duplicate of a write the run, or an earlier try of it, made is refused; after a hand-off, only
replies and hand-offs go; plan hands off to implement only with the human input that approves it
or asks for the change, or without it on a clear ticket: a plan written in this run, on a ticket where
plan never asked anything, and never on a PR whose branch isn't the factory's;
a mention of anyone outside the conversation loses its `@`. The end also scans the commits it
would push the same way, and a hit refuses the push and fails the run.

For a target repo with a Jira ticket tracker, the server also holds Jira's token, in the runner's
process, which the agent's own OS user can't read. The Jira service account is no admin, and every
write through the tools is scanned for secrets.

Beside the tools' reads, the runner puts what the agent needs of the ticket tracker in each
task's prompt (the conversation, the tickets a reviewed PR closes) or in the retro's inputs. A task
whose prompt asks for a reply (plan, retro: `mustReply` in `lib/tasks.ts`) that
signals completion without one has failed, and the run tries again. A review's reply is its
review, through `submit_review`, whose findings carry a one-click suggestion when the fix is checked and small. Why:
[`docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md`](docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md).

The agent commits; after each task that succeeded, the runner pushes the run's branch alone, when
it has new commits. It takes them as the agent made them, never through git in the agent's
checkout as itself: the agent's own git writes them to a bundle, which the runner fetches into its
own clone as data, scans (`--no-textconv --no-ext-diff`) and pushes from there. Commits that no
longer descend from the run's branch, as after a rebase, go as one commit of their files. Implement and a retro stage the PR's title and body with `open_pr`; the runner
opens the PR with `agent`, or puts the body on the open one; for implement, it then replies "I
opened #N." or "I updated #N." (on a Jira ticket, a link to the PR), and the run reviews the PR
next. Implement's `open_pr` takes its code review's result (`mustReview` in `lib/tasks.ts`): a PR
without it is refused, so the task fails, and the result goes in the run's log. Why:
[`docs/adr/0001-the-agent-gets-a-narrow-token.md`](docs/adr/0001-the-agent-gets-a-narrow-token.md).

In asf-demo, Issues: write also files the retro tickets: a retro's tools file them with a
token for that alone, which no other task's tools get. A target run reads none of asf-demo's
tickets; another agent or a person combines and prunes them. Actions: write, on each repo the
factory runs in, lets a run start its own next try, or another subject's run after a hand-off,
with `workflow_dispatch`, and the Jira receiver start a run in asf-demo.

The App needs no webhook: each team repo's workflow passes its events on (see [Team
repos](#team-repos)). A PR from a fork gets no retro: its words are untrusted, and the factory
never ran on it. The labels it uses (`agent`, `agent:plan`, `agent:implement`, `agent:review`,
`agent:retro`, `agent:working`, `needs-human`, `planned`) are made on
first use. A retro's `file_retro_ticket` makes `retro` where
it is missing, in the target repo and in asf-demo. A person or a check puts `throwaway` on a PR, or on
a ticket it closes, that is no real work: that PR gets no retro when it closes, whatever went
wrong on it, and the router logs "Ignored: … is a throwaway".

A retro files each proposal as a retro ticket with `agent` and `retro`: one for the target repo
there, one for the factory in asf-demo. It opens one retro PR that closes the target repo's tickets
it could make itself. `agent` that the App adds starts no plan, so a retro ticket waits for a
person's comment or task label.

A retro reads the Sandcastle logs of the runs on a PR from the Actions artifacts of the repo the
runs ran in, with the workflow's own token (`actions: read`), so it needs no App permission for
them.

Each line of a run's log starts with its time. The tool server adds a line for each tool call,
with its arguments (each string cut to 80 characters, every secret masked), what came of it and
how long it took.

## Variables

asf-demo's Actions variables choose how every task runs:

- `FACTORY_AGENT`: `claude` (the default) or `copilot`, the CLI the agent runs on. Claude Code needs the
  secret `CLAUDE_CODE_OAUTH_TOKEN`, Copilot CLI `COPILOT_GITHUB_TOKEN`.
- `FACTORY_MODEL_HIGH` and `FACTORY_MODEL_MEDIUM`: the model ids, as the agent's CLI spells them. Unset,
  they're Opus and Sonnet in that spelling: `claude-opus-5-5` and `claude-sonnet-5-5` on Claude Code,
  `claude-opus-5.5` and `claude-sonnet-5.5` on Copilot. High is for plan, a plan beside a task and
  retro; medium is for implement and review.
- `FACTORY_EFFORT`: how hard the agent thinks, on either CLI: `low`, `medium` or `high`. Unset,
  empty or anything else means `medium`.
- `FACTORY_POLL_STEPS`: how often a working run reads its subjects, as steps of an interval and how
  long it lasts, the last for good: `5s×5m,10s×5m,30s` (`x` works for `×`) when unset or not one.
  Its clock starts again at the run's start, at each input heard, and at each reply the factory
  posts. A Jira subject is read every 30 s, and every subject is while fewer than 20% of GitHub's
  requests are left; a rate limit's `retry-after` or reset is waited out, and logged.

These, the App's variable `FACTORY_APP_CLIENT_ID` and secret `FACTORY_APP_PRIVATE_KEY`, the live
test's secret `FACTORY_TESTER_TOKEN` and the Vercel project's `FACTORY_*` settings were named `ASF_*`
before the factory was renamed. Each is read by its `ASF_*` name when the `FACTORY_*` one is unset,
so a setup from before keeps working.

The runner enables corepack, so a target repo whose `package.json` names its `packageManager`
(pnpm, yarn) has it on PATH. A target repo sets itself up for the agent with a `factory:setup` script
in its `package.json`, such as
`"factory:setup": "pnpm install && pnpm exec playwright install --with-deps chromium"`: the runner runs it
in the target checkout at most once per run, with that package manager (`pnpm run factory:setup`; npm
without one), and skips it when there is none. A target repo with an `asf:setup` script from before the rename
renames it to `factory:setup`: the runner runs no other. It runs only for the tasks that may change code and
run the repo's checks (`setup` in `lib/tasks.ts`): before implement's agent, and for a comment
response or a retro when its agent calls the `prepare_checkout` tool, as it will change code. Plan
and review never get it, as a setup can take minutes. It runs with the job's environment
without the factory's secrets (`lib/setup.ts`): no App key or token, no Jira credentials, no
Actions file that sets a later step's environment. Its output goes in the job's log and the run log; a setup that
fails fails the run before the agent starts. Without one, the agent installs what it needs itself.

When the agent runs as its own user (`FACTORY_AGENT_USER`), so does `factory:setup`: through sudo, in that
user's home, without the runner's environment and without sudo rights, so it can't install system packages.
A repo that needs system packages installs them in its caller workflow, before the factory step.

## One run per subject

A run does one or more tasks on one ticket or PR, one after the other in one job
(`.github/workflows/factory.yml`):

0. **Intake** (`lib/intake.ts`), a light job outside the queue, takes the trigger in: whatever
   started the run, a GitHub event, a Jira event the receiver passes on, or a run the factory
   starts itself, as End's next try. It drops a trigger that starts nothing (the App's own, a
   visitor's, `agent:working` or `needs-human` a person adds) and writes a pending mark for the
   rest; the factory writes its own runs' marks itself.
1. **The routing step** (`lib/router.ts`), the run job's first, picks the run's subject, its try
   and its first task from the state of the subjects in its queue and the queue's pending marks,
   or ends the job before any setup. A trigger's author must direct the factory; the subject's
   state decides, in this order:
   - A failed try's checklist carries on from its first task not done.
   - A hand-off's mark starts its task, with its instruction.
   - A closed PR gets a retro, once, when something went wrong on it.
   - A task label still on (`agent:plan`, `agent:implement`, `agent:review`) starts its task: it
     comes off when the task ends.
   - A person's input no reply has handled starts plan: on a ticket it carries the grilling on;
     on a PR, with the PR's diff and review threads, it answers in the thread written in and
     decides what runs: implement on the PR's branch with the instruction, a review, or nothing
     more. On a PR whose branch isn't the factory's, plan only answers. A person's PR without
     `agent` gets nothing, unless their input mentions the App as `@<its slug>`.
   - A factory PR that has no review from the factory, or whose head moved since its last one,
     gets a review.
   - A ticket with `agent` that the factory never answered starts plan, but for a retro ticket,
     which waits for a person.
2. **The runner** (`lib/runner.ts`) does each task as a CLI call with its own prompt, against the
   run's one factory tool server. The same task again right after itself, as plan after new input
   in the warm window, carries on its agent's session (Sandcastle's `resumeSession`) when the
   agent's home still has it; a different or stopped task starts afresh. A resumed session gets
   one iteration: one that ends it without the completion signal starts afresh in the same step,
   with the task's own iterations, and counts as no further restart. After each task (`lib/runs.ts`): a `hand_off` goes on in the run;
   implement's or a retro's PR, and a push to a PR, as plan's fix there, get a review; a ticket's
   run hands input left on its PR to plan there before it ends; input that came while plan or a
   retro worked, or a note a plan beside the task left, starts plan. A reply without a hand-off
   ends the run. A hand-off to another subject puts that task's label there, the App's comment
   with the task and its instruction, and a pending mark that points at it in that subject's
   queue, which gets a run as the run settles.
   While implement or review works, the runner reads the run's subjects (`FACTORY_POLL_STEPS`), and a
   person's new entry starts a plan beside the task, one at a time, in a throwaway copy of the
   checkout, with its own bearer, for at most 10 minutes: it replies, and directs the run with
   `direct_run`: carry on, with a note for the next task; redirect implement, which stops it, puts
   its work on `agent/<key>-wip` and starts it again with the instruction, its one restart; or
   stop. The working comment gets a line per decision.
3. **Limits**: each task runs once on a subject in a run, but for one review-fix round (a second
   review after a pushed fix) and one restart after a plan's stop or redirect; each task keeps its agent limit (`minutes` in `lib/tasks.ts`); and no task starts
   after the run's first 60 minutes. On a limit the run stops at the next task boundary, its
   working comment notes where, and the subject gets `needs-human` until a person writes.
4. **The end** (`runner/bin/end.ts`, `lib/run-end.ts`) takes the working comment and `agent:working`
   off, and deletes the marks whose work the run did. A run that failed writes its next try's
   mark and starts it, up to 3 per subject, which carries on from the first task of the checklist
   that isn't done; after the third, the working comment gives way to "I couldn't finish …" and
   `needs-human`. A person's cancel gets no retry. Any other stop is a failed try: one before the
   tasks, as an install that fails, and the job's 100-minute timeout, which the end tells from a
   person's cancel by when the cancel came (`lib/runs.ts` `cancelledByPerson`).

People see one working comment per run, with a checklist of its tasks, rewritten at each task's
start and end; `agent:working` while the run works; and the task label of the task at work. The
factory keeps no state of its own between runs: the task labels, the working comment's checklist,
`agent/<key>` and its PR, and the tags on its replies say where a subject stands.

One run at a time works on a subject, and on a ticket and its PRs together: the run's job has a
concurrency group per queue (`lib/tasks.ts` `queueOf`), with `cancel-in-progress: false`. A
ticket's queue is `agent/<key>`, which its factory PRs share: those the App opened from
`agent/<key>`. A retro's PR, from `agent/retro-<number>`, has its own, and any other PR
`pr-<number>`, a person's from an `agent/` branch too; a PR from an `agent/<key>-wip` branch, where
a stopped task's work goes, gets no run. The caller builds the queue from the trigger; it can't
tell who opened a PR, and a comment on a PR doesn't say the PR's head, so it waits in
`pr-<number>`, and a run in the wrong queue moves the mark to the right one and starts a run there.

Nothing pending is dropped. GitHub keeps one run waiting per queue, the newest, and cancels the
one it replaces before it runs a step, so what a trigger asks for lives outside any run, as a
**pending mark** (`lib/pending.ts`): a git ref per trigger, `refs/factory/pending/<queue>/<id>`
in the target repo, pointing at a blob with the trigger, the subject, its try, and a hand-off's
comment. Intake writes it before the run job waits; the factory writes one before
it starts any run itself, as a retry, a hand-off or the queue's other work. The run that waits
routes from its queue's subjects and every mark there, whatever its own trigger: a mark for a
closed PR brings its retro, a person's reply lifts `needs-human`, and tries count per subject. A
mark that asks for nothing goes at routing; the run's own go once their work is done or handed on
as a new mark, and a killed job leaves them. When it ends, a queue with marks left gets a run.
**The sweep** (`lib/sweep.ts`), on the caller's schedule every 30 minutes, starts a run in each
queue whose marks waited 15 minutes with no run active there, and takes off an `agent:working`
left with no run in its subject's queue.

A mark is a pointer, not authority: anyone who may push can write a ref. The router reads back
what a mark claims before it acts on it: the comment, review, label or close its trigger names,
and who made it, for the director and `needs-human` checks; the subject's state for the factory's
own marks, which ask for nothing more; and for a hand-off, the App's own comment on the subject
that holds its task and instruction (`lib/reply.ts` `handOffBody`), which the run that takes it
marks taken. A mark whose claim doesn't hold is deleted, and the log says why. Each pickup by the
sweep counts as a try of its subject, as a job killed without its end leaves its marks: after the
third, the subject gets "I couldn't finish …" and `needs-human`, and its marks go. When intake
can't write a mark, it fails, loud, and the run job still follows on the trigger itself.

**Stopping work.** Say stop: a director's reply that a plan beside the working task, or at a task
boundary, takes as `direct_run` stop ends the run's work, and clears the queue's marks on the
subjects it worked on, so no run, nor the sweep, starts that work again. Cancelling the run at work
does the same: its end clears those marks too. Cancelling a run that still waits doesn't: GitHub
cancels waiting runs itself as it replaces them, so its mark stays and the queue's next run, or the
sweep, does the work; to drop that, delete the mark's ref (`refs/factory/pending/…`) or take `agent`
off.

A run that stops at a limit keeps what plans beside it left for its next step in its note; the plan
that carries on, in the warm window too, gets it. Input that comes while a run works is heard by
that run's polling; the run waiting behind it then finds it answered, and its mark goes.

## Team repos

A team repo calls the central workflow on its events, its triggers, as asf-demo does in
`.github/workflows/factory-events.yml`:

```yaml
run-name: factory · ${{ inputs.repo || github.repository }}#${{ inputs.number || github.event.issue.number || github.event.pull_request.number }} · try ${{ inputs.try || '1' }} · ${{ inputs.queue || (github.event.pull_request && (startsWith(github.event.pull_request.head.ref, 'agent/') && github.event.pull_request.head.ref || format('pr-{0}', github.event.pull_request.number))) || (github.event.issue.pull_request && format('pr-{0}', github.event.issue.number)) || format('agent/{0}', github.event.issue.number) }}
on:
  issues: { types: [opened, edited, labeled] }
  issue_comment: { types: [created, edited] }
  pull_request: { types: [opened, edited, labeled, synchronize, closed] }
  pull_request_review: { types: [submitted, edited] }
  pull_request_review_comment: { types: [created, edited] }
  schedule: [{ cron: "*/30 * * * *" }]
  workflow_dispatch:
    inputs:
      repo: { required: true }
      number: { required: true }
      try: { default: "1" }
      queue: { required: true }
      trigger: { default: "" }
permissions: { actions: read, contents: read }
jobs:
  factory:
    if: github.event_name == 'workflow_dispatch' || github.event_name == 'schedule' || github.event.sender.type != 'Bot'
    uses: rubenterlingen/asf-demo/.github/workflows/factory.yml@main
    with:
      repo: ${{ inputs.repo }}
      number: ${{ inputs.number }}
      try: ${{ inputs.try }}
      trigger: ${{ inputs.trigger }}
      queue: >-
        ${{ inputs.queue
        || (github.event.pull_request && (startsWith(github.event.pull_request.head.ref, 'agent/')
        && github.event.pull_request.head.ref || format('pr-{0}', github.event.pull_request.number)))
        || (github.event.issue.pull_request && format('pr-{0}', github.event.issue.number))
        || format('agent/{0}', github.event.issue.number) }}
    secrets: inherit
```

The `run-name` carries the subject, for people reading the Actions tab, and the queue last, which
the sweep reads to tell which queues have a run: a called workflow's own isn't used. The
`schedule` runs the sweep instead of a run. The `if:` keeps the
App's own events out, but for the runs the factory starts itself through
`workflow_dispatch`, which pass the subject's queue. `queue` is the subject's queue, built from the
trigger with `format()` and `startsWith()`, as expressions can't cut strings: `agent/<number>` for
an issue, a PR's head when it starts with `agent/`, else `pr-<number>`. The factory
works as the platform team's App, with installation tokens; the App, its variables and secrets
(`FACTORY_APP_CLIENT_ID`, `FACTORY_APP_PRIVATE_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`) live in the
team repo or its organization, and the App is installed on the team repo and on asf-demo, in one
owner. `factory.yml` checks asf-demo out at its `factory-ref` input, `main` by default.

## Jira

A target repo's ticket trackers are in `lib/trackers.ts` (`TARGETS`), its default first:
`rubenterlingen/portfolio` has its GitHub Issues, then Jira project `POR` on
`rubenterlingen.atlassian.net`. The factory acts on the events of each. A ticket's key says where it lives:
`42` is a GitHub issue, `POR-1` a ticket of `POR`, worked on `agent/POR-1`. A ticket the factory
files that follows no other, as a retro's ticket about the repo, goes in the default ticket tracker.
PRs stay on GitHub: a PR names its GitHub ticket with `Closes #42` in its body, and its Jira ticket
with the key at its title's start, `POR-1 Add a page`, as Jira's GitHub integration links them.
Implement's end puts the key there; review and retro read every ticket a PR names.
Until #124, a Jira ticket's runs, in asf-demo, and its PR's, in the team repo, don't share a queue.

On Jira the factory sets the same labels, and never a ticket's status. The runner shows the agent Jira's
rich text as Markdown, a mention as `@Display Name`, and the tool server posts the agent's Markdown
as Jira's (`lib/adf.ts`). A comment's hidden tag is a comment property, `factory`, which people don't see. A
person directs the factory on a Jira ticket when they wrote on it (its body, a comment, a label
or an edit) with a person's account (type `atlassian`, not `app` or `customer`). Jira lets only
those with access to the project write there, so **whoever may comment on a paired project may
direct the factory there**: the project's permission scheme is the gate. The service account needs
no admin role for this.

The factory calls Jira's REST API v3 as an Atlassian service account, through Atlassian's API gateway
(`https://api.atlassian.com/ex/jira/<cloud ID>`; the cloud ID comes from the site's
`/_edge/tenant_info`): with Basic auth when `JIRA_EMAIL` is set, else with the token as a Bearer
token. Its token needs the scopes `read:jira-work`, `write:jira-work` and `read:jira-user`: the last
reads who the service account is.

To set it up:

1. In the Vercel project: `FACTORY_APP_CLIENT_ID`, `FACTORY_APP_PRIVATE_KEY`, `FACTORY_REPO`
   (`rubenterlingen/asf-demo`), `FACTORY_REF` when the runs start from another branch than
   `main`, `JIRA_API_TOKEN`, `JIRA_EMAIL` (the service account's) and `JIRA_WEBHOOK_SECRET`. The
   receiver starts a run of `factory.yml` in asf-demo per event, with the event as its trigger and
   the ticket's queue, `agent/<key>`; an event of the service account's own starts nothing.
2. In asf-demo's Actions: the secret `JIRA_API_TOKEN` and the variable `JIRA_EMAIL`, for the run
   and its tool server, in the runner's process alone.
3. One admin webhook in Jira (System → WebHooks) to the receiver's `/api/jira`, with JQL
   `project = POR`, the events Issue created, Issue updated, Comment created and Comment updated,
   and the secret: the receiver checks its `X-Hub-Signature` (`sha256=<HMAC-SHA256 of the body>`).
   A delivery for a project `TARGETS` doesn't have is ignored.

## Live test

`.github/workflows/live-test.yml` has a test account go through whole conversations with the
factory on asf-demo, as a person would. It runs weekly, Mondays at 05:13 UTC, and by hand with
`workflow_dispatch`. Each pass opens one throwaway ticket labelled `live-test` and plays four
scenarios on it, one after the other:

1. A conversation: a vague ticket and `agent` get plan's questions; the test account says go, and
   the same run goes on: `agent:implement` follows, implement replies with the PR line alone, and
   the review posts on the PR.
2. Input beside the work: two comments while implement works get a plan's answer beside it, in the
   same run, and none waits for its end.
3. A thread: a reply to one of the review's inline comments gets its answer in that thread, and
   that run replies nowhere else on the PR. A review without inline comments skips this one.
4. A retro: the PR closes unmerged, the retro replies on it, and its retro tickets carry `agent`
   and `retro`.

It is also the factory's smoke test: a pass proves the whole path works with real GitHub, from
a person's label to the replies. It checks the shape, never the words: which task replied, how often and where, the labels and when
they changed, no duplicate answers, no working comment left at the end, each working comment
within 90 s of the event that started its run, and each reply within its task's limit (3 to 5
minutes), by GitHub's clock. A failed check fails the run. The job's summary lists each check with
its time and result, and the conversation's shape: who did what, where, and when.

Whatever happens, also on a failure or a cancelled job, it closes what the pass opened: the ticket
and the factory's PRs for it first, then the PRs' branches, then their retro PRs and retro tickets,
as not planned. A retro ticket is one the retro's reply names, one whose body has the PR's URL, or
one a retro PR closes. A PR's close starts its retro, so a failed pass waits up to the retro's limit
for its reply before closing its work, also for a retro that was late. A cancelled job has about
10 s, so a cancelled pass doesn't wait, and can leave a retro's work open.

To set it up:

1. Create the GitHub account `asf-tester`, and give it Triage on asf-demo.
2. Make a classic personal access token for it with the `public_repo` scope (`repo` while
   asf-demo is private), and add it to asf-demo's Actions secrets as `FACTORY_TESTER_TOKEN`: a
   fine-grained token can't reach a repo another person owns. The account opens, labels, comments
   and closes with it, and reads with it; the job's own token makes the `live-test` label and
   deletes the PRs' branches, which Triage can't.
3. Set your own Watch on asf-demo to "Participating and @mentions", or each pass notifies you of
   every comment.
