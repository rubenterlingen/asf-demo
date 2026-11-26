# ASF demo

A demo of ASF: agents that pick up a repository's tickets, open PRs and answer comments,
while humans approve plans and merge.

It runs on GitHub Actions for `rubenterlingen/portfolio`. The long-term goal is an App:
install it on a repository and the factory runs there.

## The GitHub App

The App's repository permissions, on the target repo and on asf-demo:

- Contents: write: a run's end pushes the run's branch.
- Issues: write: comments, working comments and labels on tickets and PRs.
- Pull requests: write: opens PRs, and posts the review task's reviews.
- Metadata: read: who may direct the factory, and who last pushed to a PR's branch.
- Checks: read and Commit statuses: read, on the target repo: the CI results a retro reads.

Begin and end work with the App's full token. A run's agent gets a git credential that only reads
the target repo (Contents: read), so it can't push, and, for a task whose prompt still calls `gh`,
a `GH_TOKEN` with only its task's permissions (`lib/tasks.ts`, `gh`):

| Task | `GH_TOKEN` |
|---|---|
| smoke | Metadata: read |
| review | Pull requests: write, Contents: read |
| implement, comment response | Contents, Pull requests: read |
| triage, plan, retro | none |

Beside it, Begin starts the run's ASF tool set, `asf` (`lib/tools/`): an MCP server over stdio
that Claude Code gets with `--mcp-config` and Copilot CLI with `--additional-mcp-config`, with
Copilot's own built-in servers off (`--disable-builtin-mcps`). The target repo's own MCP servers
still load; one it names `asf` loses to ASF's. The server gets a token of its own, with Issues and
Pull requests write and the CI results read, never Contents write. Each task's tools are a row in
`lib/tasks.ts` (`tools`); every call goes in the run log, and a write that holds one of the run's
secrets or a token's shape is refused and fails the run: the end then posts none of the run's
outbox. The end also scans the commits it would push the same way, and a hit refuses the push and
fails the run. Triage and plan talk to the ticket or PR through these tools alone; the other tasks still
write to their outbox (`outbox` in `lib/tasks.ts`).

For a target repo with a Jira ticket tracker, the server also holds Jira's token, until the
sandbox (#74): on Actions the agent runs as the same user, so it can read the server's environment
in `/proc`, as it can the server's GitHub token. The Jira service account is no admin, and every
write through the tools is scanned for secrets.

Beside the tools, the agent reads nothing from the ticket tracker: Begin puts what it needs of it in
the prompt (the conversation, the tickets a reviewed PR closes) or in the retro's inputs. An outbox
task's agent writes its replies, label changes and a ticket's new body to its outbox, `.asf/` in the
checkout, and the run's end posts them through the ticket tracker (`lib/outbox.ts`,
`lib/tracker.ts`), whatever the run's result, before anything else. A retro's tickets go there
too, and the end files them first. A run of a task whose prompt asks for a reply (triage, plan,
comment response, smoke, retro: `mustReply` in `lib/tasks.ts`) that signals completion with no
reply, through the tools or in its outbox, has failed: the end posts none of its outbox, and it
tries again. A review's
review is the agent's only own write. Why:
[`docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md`](docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md).

The agent commits; the run's end pushes the run's branch alone, when it has new commits, after a
run that succeeded. For implement and a retro, the agent writes the PR's title and body to
`.asf/pr.md`, and the end opens the PR with `agent` and `agent:review`, or puts the body on the
open one; for implement, it then replies "I opened #N." or "I updated #N." (on a Jira ticket, a
link to the PR). Implement also writes its code review's result to `.asf/review.md` (`mustReview`
in `lib/tasks.ts`): a PR without it fails the run, and the result goes in the run's log. Why:
[`docs/adr/0001-the-agent-gets-a-narrow-token.md`](docs/adr/0001-the-agent-gets-a-narrow-token.md).

In asf-demo, Issues: write also files the retro tickets: a retro's begin reads the open ones with
a token that only reads them, and its end files them with one for that alone. Actions: write, on asf-demo only, lets the webhook receiver start the task runs with
`workflow_dispatch`, cancel a comment response a work task replaces, and read which runs are at
work.

It subscribes to the Issues, Issue comment, Pull request, Pull request review and Pull
request review comment events; Pull request's `closed` starts the retros. A PR from a fork
gets no retro: its words are untrusted, and the factory never ran on it. The labels it uses
(`agent`, `agent:plan`, `agent:implement`, `agent:review`, `agent:retro`,
`agent:input-pending`, `agent:working`, `needs-human`, `planned`) must exist in the target
repo: `gh pr create --label` fails on a missing one. A retro's end makes `retro` where it is
missing, in the target repo and in asf-demo. A person or a check puts `throwaway` on a PR, or on
a ticket it closes, that is no real work: that PR gets no retro when it closes, whatever went
wrong on it, and the router logs "Ignored: … is a throwaway".

A retro files each proposal as a retro ticket with `agent` and `retro`: one for the target repo
there, one for the factory in asf-demo. It opens one retro PR that closes the target repo's tickets
it could make itself. `agent` that the App adds starts no triage, so a retro ticket waits for a
person's comment or task label.

A retro reads the Sandcastle logs of the runs on a PR from asf-demo's Actions artifacts, with
the workflow's own token, so it needs no App permission for them.

Each line of a run's log starts with its time. A `gh` first on the agent's PATH adds a start and
an end line for each `gh` call, with its arguments (each cut to 80 characters), its exit code and
how long it took; it passes the call's input, output and exit code through unchanged.

## Variables

asf-demo's Actions variables choose how every task runs:

- `ASF_AGENT`: `claude` (the default) or `copilot`, the CLI the agent runs on.
- `ASF_COPILOT_MODEL`: the Copilot model; unset means `auto`, Copilot's own pick.
- `ASF_EFFORT`: how hard the agent thinks, on either CLI: `low`, `medium` or `high`. Unset,
  empty or anything else means `medium`.

The runner enables corepack, so a target repo whose `package.json` names its `packageManager`
(pnpm, yarn) has it on PATH. A target repo sets itself up for the agent with an `asf:setup` script
in its `package.json`, such as
`"asf:setup": "pnpm install && pnpm exec playwright install --with-deps chromium"`: Begin runs it
in the target checkout before the agent, with that package manager (`pnpm run asf:setup`; npm
without one), and skips it when there is none. It runs only for the tasks that may change code and
run the repo's checks: implement, comment response and retro (`setup` in `lib/tasks.ts`). Triage,
plan, review and smoke skip it, as a setup can take minutes. It runs with the job's environment
without ASF's secrets (`lib/setup.ts`): no App key or token, no Jira or Redis credentials, no
Actions file that sets a later step's environment. Its output goes in the job's log and the run log; a setup that
fails fails the run before the agent starts. Without one, the agent installs what it needs itself.

## Routing

The webhook receiver (`web/`, on Vercel) answers GitHub or Jira at once, then routes the event in
process: it posts the working comment and starts the task's run. A run's end routes its own
pending input and retry the same way, from the job. Events for one ticket or PR are routed one
at a time, under a lock in Upstash Redis; an event that finds the lock taken for a minute is
logged and dropped. Each routing decision is one line in Vercel's logs, or in the job's log.

A work task (implement, smoke or a retro) isn't interruptible: input waits for its run with
`agent:input-pending`. The router finds the runs at work from the runs list and from the working
comments, whose tags name their run and task: it asks Actions about a comment's run by ID, because
GitHub lists a run it has just created only after a while, and a young comment no run has claimed
yet counts as its task starting. `agent:working` shows people a work task is at work: the router
puts it on, under the lock and before the run starts, and the run's end takes it off, unless its
retry or another work run is at work there. The router takes off a label no work run is behind,
with a line in the log.

To set it up:

1. Add Upstash Redis to the Vercel project from the Vercel Marketplace. It sets
   `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
2. Beside them, the Vercel project needs `GITHUB_WEBHOOK_SECRET`, `ASF_APP_CLIENT_ID`,
   `ASF_APP_PRIVATE_KEY` and `ASF_REPO` (`rubenterlingen/asf-demo`), and `ASF_REF` for the
   branch the runs start from when it isn't `main`. The route may run for 300 s
   (`web/vercel.json`), which needs Fluid compute.
3. In asf-demo's Actions secrets, add the same two, `KV_REST_API_URL` and
   `KV_REST_API_TOKEN`, for the runs' end step.
4. Give the App Actions: write on asf-demo.

## Jira

A target repo's ticket trackers are in `lib/trackers.ts` (`TARGETS`), its default first:
`rubenterlingen/portfolio` has its GitHub Issues, then Jira project `POR` on
`rubenterlingen.atlassian.net`. ASF acts on the events of each. A ticket's key says where it lives:
`42` is a GitHub issue, `POR-1` a ticket of `POR`, worked on `agent/POR-1`. A ticket the factory
files that follows no other, as a retro's ticket about the repo, goes in the default ticket tracker.
PRs stay on GitHub: a PR names its GitHub ticket with `Closes #42` in its body, and its Jira ticket
with the key at its title's start, `POR-1 Add a page`, as Jira's GitHub integration links them.
Implement's end puts the key there; review and retro read every ticket a PR names.

On Jira the factory sets the same labels, and never a ticket's status. Begin shows the agent Jira's
rich text as Markdown, a mention as `@Display Name`, and End posts the agent's Markdown as Jira's
(`lib/adf.ts`). A comment's hidden tag is a comment property, `asf`, which people don't see. A
person directs the factory on a Jira ticket when they wrote on it (its body, a comment, a label
or an edit) with a person's account (type `atlassian`, not `app` or `customer`). Jira lets only
those with access to the project write there, so **whoever may comment on a paired project may
direct the factory there**: the project's permission scheme is the gate. The service account needs
no admin role for this.

ASF calls Jira's REST API v3 as an Atlassian service account, through Atlassian's API gateway
(`https://api.atlassian.com/ex/jira/<cloud ID>`; the cloud ID comes from the site's
`/_edge/tenant_info`): with Basic auth when `JIRA_EMAIL` is set, else with the token as a Bearer
token. Its token needs the scopes `read:jira-work`, `write:jira-work` and `read:jira-user`: the last
reads who the service account is.

To set it up:

1. In the Vercel project: `JIRA_API_TOKEN`, `JIRA_EMAIL` (the service account's) and
   `JIRA_WEBHOOK_SECRET`.
2. In asf-demo's Actions: the secret `JIRA_API_TOKEN` and the variable `JIRA_EMAIL`, for Begin and
   the end step, and the run's tool server, whose environment the agent can read until the
   sandbox (#74).
3. One admin webhook in Jira (System → WebHooks) to the receiver's `/api/jira`, with JQL
   `project = POR`, the events Issue created, Issue updated, Comment created and Comment updated,
   and the secret: the receiver checks its `X-Hub-Signature` (`sha256=<HMAC-SHA256 of the body>`).
   A delivery for a project `TARGETS` doesn't have is ignored.

## Canary

`.github/workflows/canary.yml` proves the whole path works with real GitHub, Vercel and Redis.
It runs daily at 04:47 UTC, and by hand with `workflow_dispatch`. It adds `agent:smoke` to
asf-demo #44 as the App, so GitHub sends the receiver a real signed webhook, and fails when:

- the working comment didn't come within 10 s of the label;
- the smoke run didn't reply within 3 minutes;
- a working comment is still on #44 a minute after the reply;
- the smoke run's end step logged a Redis error.

It always takes `agent:smoke` off again and deletes the smoke run's comments, so #44 stays empty,
and writes to the job's summary how long the working comment, the smoke run's start and the reply
took after the label, by GitHub's clock, and each check's result. Smoke runs don't count for the
chain guard, so the daily runs never pause #44. #44 must stay open, without other labels: another
label would start another task.

## Live test

`.github/workflows/live-test.yml` has a test account go through whole conversations with the
factory on asf-demo, as a person would. It runs weekly, Mondays at 05:13 UTC, and by hand with
`workflow_dispatch`. Each pass opens one throwaway ticket labelled `live-test` and plays four
scenarios on it, one after the other:

1. A conversation: a vague ticket and `agent` get triage's reply and `agent:plan`, then plan's;
   the test account says go, `agent:implement` follows, implement replies with the PR line alone,
   and the review posts on the PR.
2. Input that waits: two comments while implement works wait with `agent:input-pending` and the
   working comment's "Then I'll read your new comment.", and one comment response answers both
   after implement's reply, none beside it.
3. A thread: a reply to one of the review's inline comments gets its answer in that thread, and
   that run replies nowhere else on the PR. A review without inline comments skips this one.
4. A retro: the PR closes unmerged, the retro replies on it, and its retro tickets carry `agent`
   and `retro`.

It checks the shape, never the words: which task replied, how often and where, the labels and when
they changed, no duplicate answers, no working comment left at the end, each working comment
within 10 s of the event that started its run, and each reply within its task's limit (3 to 5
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
   asf-demo is private), and add it to asf-demo's Actions secrets as `ASF_TESTER_TOKEN`: a
   fine-grained token can't reach a repo another person owns. The account opens, labels, comments
   and closes with it, and reads with it; the job's own token makes the `live-test` label and
   deletes the PRs' branches, which Triage can't.
3. Set your own Watch on asf-demo to "Participating and @mentions", or each pass notifies you of
   every comment.
