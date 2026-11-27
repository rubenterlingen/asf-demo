# ASF demo

A demo of ASF: agents that pick up a repository's tickets, open PRs and answer comments,
while humans approve plans and merge.

It runs on GitHub Actions for `rubenterlingen/portfolio`, and smoke on the sandbox route on Vercel
(below), where the other tasks follow, one slice each (#80). The long-term goal is an App:
install it on a repository and the factory runs there.

## The GitHub App

The App's repository permissions, on the target repo and on asf-demo:

- Contents: write: a run's end pushes the run's branch.
- Issues: write: comments, working comments and labels on tickets and PRs.
- Pull requests: write: opens PRs, and posts the review task's reviews.
- Metadata: read: who may direct the factory, and who last pushed to a PR's branch.
- Checks: read and Commit statuses: read, on the target repo: the CI results a retro reads.

Begin and end work with the App's full token. A run's agent gets a git credential that only reads
the target repo (Contents: read), so it can't push, and no other token: no `GH_TOKEN`.

The agent's only route out is the run's ASF tool set, `asf` (`lib/tools/`): an MCP server over
stdio that Begin sets up, which Claude Code gets with `--mcp-config` and Copilot CLI with
`--additional-mcp-config`, with Copilot's own built-in servers off (`--disable-builtin-mcps`). The
target repo's own MCP servers still load; one it names `asf` loses to ASF's. The server gets a token
of its own, with Issues and Pull requests write and the CI results read, never Contents write; a
retro's server also gets one that only files issues in asf-demo. Each task's tools are a row in
`lib/tasks.ts` (`tools`), and the rules live in the server's code: every call goes in the run log;
a write that holds one of the run's secrets or a token's shape is refused and fails the run; an
exact duplicate of a write the run, or an earlier try of it, made is refused; after a hand-off, only
replies and hand-offs go; plan hands off to implement only with the human input that approves it;
a mention of anyone outside the conversation loses its `@`. The end also scans the commits it
would push the same way, and a hit refuses the push and fails the run.

For a target repo with a Jira ticket tracker, the server also holds Jira's token, until the
sandbox (#74): on Actions the agent runs as the same user, so it can read the server's environment
in `/proc`, as it can the server's GitHub token. The Jira service account is no admin, and every
write through the tools is scanned for secrets.

Beside the tools' reads, Begin puts what the agent needs of the ticket tracker in the prompt (the
conversation, the tickets a reviewed PR closes) or in the retro's inputs. A run of a task whose
prompt asks for a reply (triage, plan, comment response, smoke, retro: `mustReply` in
`lib/tasks.ts`) that signals completion without one has failed, and it tries again: the end uploads the
run's journal of writes, and the retry's prompt lists what its earlier tries already did, by run
tag. A review's reply is its review, through
`submit_review`. Why:
[`docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md`](docs/adr/0002-the-runner-talks-to-the-ticket-tracker.md).

The agent commits; the run's end pushes the run's branch alone, when it has new commits, after a
run that succeeded. Implement and a retro stage the PR's title and body with `open_pr`; the end
opens the PR with `agent` and `agent:review`, or puts the body on the open one; for implement, it then replies "I opened #N." or "I updated #N." (on a Jira ticket, a
link to the PR). Implement's `open_pr` takes its code review's result (`mustReview` in
`lib/tasks.ts`): a PR without it is refused, so the run fails, and the result goes in the run's
log. Why:
[`docs/adr/0001-the-agent-gets-a-narrow-token.md`](docs/adr/0001-the-agent-gets-a-narrow-token.md).

In asf-demo, Issues: write also files the retro tickets: a retro's tool server files them with a
token for that alone, which no other task's server gets. A target run reads none of asf-demo's
tickets; another agent or a person combines and prunes them. Actions: write, on asf-demo only, lets the webhook receiver start the task runs with
`workflow_dispatch`, cancel a comment response a work task replaces, and read which runs are at
work.

It subscribes to the Issues, Issue comment, Pull request, Pull request review and Pull
request review comment events; Pull request's `closed` starts the retros. A PR from a fork
gets no retro: its words are untrusted, and the factory never ran on it. The labels it uses
(`agent`, `agent:plan`, `agent:implement`, `agent:review`, `agent:retro`,
`agent:input-pending`, `agent:working`, `needs-human`, `planned`) must exist in the target
repo: `gh pr create --label` fails on a missing one. A retro's `file_retro_ticket` makes `retro` where
it is missing, in the target repo and in asf-demo. A person or a check puts `throwaway` on a PR, or on
a ticket it closes, that is no real work: that PR gets no retro when it closes, whatever went
wrong on it, and the router logs "Ignored: … is a throwaway".

A retro files each proposal as a retro ticket with `agent` and `retro`: one for the target repo
there, one for the factory in asf-demo. It opens one retro PR that closes the target repo's tickets
it could make itself. `agent` that the App adds starts no triage, so a retro ticket waits for a
person's comment or task label.

A retro reads the Sandcastle logs of the runs on a PR from asf-demo's Actions artifacts, with
the workflow's own token, so it needs no App permission for them.

Each line of a run's log starts with its time. The tool server adds a line for each tool call,
with its arguments (each string cut to 80 characters, every secret masked), what came of it and
how long it took.

## The sandbox route

A task on the sandbox route (`sandbox` in `lib/tasks.ts`; smoke, for now) runs in its subject's warm
session, with no Actions run: a named, persistent Vercel Sandbox per subject (`lib/sandbox.ts`), with
the target checked out and Copilot CLI installed when it is created, and a Copilot session whose ID
comes from the subject, which every run there resumes. The router lists the run in Redis, under the
subject's lock, and hands it its working comment; then, outside the lock, it begins the run, signs its
pass and starts `copilot -p` as a detached command in the sandbox, beside a wrapper that posts how the
agent ended to `/api/asf/end` (`lib/sandbox-route.ts`). That end wraps the run up as a run's end on
Actions does: the working comment, `agent:working`, the retry and the pending input. Each input gives
a running sandbox 15 more minutes; a new or resumed one has 15 minutes of its own. An idle one stops,
and its filesystem comes back with the next input. Why:
[`docs/adr/0003-a-warm-session-per-subject-on-vercel-sandbox.md`](docs/adr/0003-a-warm-session-per-subject-on-vercel-sandbox.md).

The agent's tools there are the asf function's, `/api/asf/mcp`: the same tools and rules as the server
over stdio, as MCP over HTTP, with each call's own token, which writes Issues and Pull requests and is
revoked once the call is answered. A call needs the run's pass: signed with `ASF_PASS_KEY`, unexpired
(45 minutes), and naming a run that is at work and hasn't ended; the end revokes it. The function
takes the run's scope from the pass alone, and the pass's tools narrow its task's. The sandbox's
firewall adds the pass to the VM's requests to the function's host, a token that only reads the target
to its requests to `github.com`, and Copilot's token, in place of a dummy, to its requests to Copilot's
hosts (`api.github.com` and `api.githubcopilot.com` with each plan's); npm's registry is the only
other host it reaches. The run log, the journal of writes and the mark of a run a write failed live in
Upstash Redis, keyed by run; each run log ends with the run's timings since the route: the sandbox,
the agent's start, the first tool call, the reply and the end.

Actions queues a run behind its group's, and the sandbox route doesn't: a run there that takes over no
other starts only when its group has no run at work on the subject, and the router ignores the event
otherwise.

To set it up, in the receiver's Vercel project:

1. `COPILOT_GITHUB_TOKEN` (sensitive, Production): a fine-grained token with Copilot Requests. Only
   the sandbox's firewall holds it.
2. `ASF_PASS_KEY` (sensitive): a random key of 32 bytes or more, which signs the passes.
3. `ASF_COPILOT_MODEL` and `ASF_EFFORT`, as the Actions variables below; unset means `auto` and
   `medium`.
4. `ASF_HOST`, the function's host as the sandbox reaches it, only when it isn't the production
   domain Vercel names in `VERCEL_PROJECT_PRODUCTION_URL`.

The Sandbox SDK signs in with the deployment's OIDC token, so the project needs no Vercel token.

## Variables

asf-demo's Actions variables choose how every task on Actions runs:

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
`agent:input-pending`. The router finds the runs at work from the runs list, the sandbox route's
list in Redis, and the working comments, whose tags name their run and task: it asks Actions about a comment's run by ID, because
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
   branch the runs start from when it isn't `main`. Each route may run for 300 s
   (`web/vercel.json`), which needs Fluid compute.
3. In asf-demo's Actions secrets, add the same two, `KV_REST_API_URL` and
   `KV_REST_API_TOKEN`, for the runs' end step and the canary.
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
rich text as Markdown, a mention as `@Display Name`, and the tool server posts the agent's Markdown
as Jira's (`lib/adf.ts`). A comment's hidden tag is a comment property, `asf`, which people don't see. A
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
- the smoke run's end, on the sandbox route, logged no `end ok` in its run log in Redis within 3
  minutes of the reply. It reads Redis with asf-demo's Actions secrets `KV_REST_API_URL` and
  `KV_REST_API_TOKEN`.

It always takes `agent:smoke` off again and deletes the smoke run's comments, so #44 stays empty,
and writes to the job's summary how long the working comment, the agent's start (by the router's
clock) and the reply took after the label, by GitHub's clock, and each check's result. Smoke runs don't count for the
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
