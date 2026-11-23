# ASF demo

A demo of ASF: agents that pick up a repository's tickets, open PRs and answer comments,
while humans approve plans and merge.

It runs on GitHub Actions for `rubenterlingen/portfolio`. The long-term goal is an App:
install it on a repository and the factory runs there.

## The GitHub App

The App's repository permissions, on the target repo and on asf-demo:

- Contents: write: pushes the run's branch.
- Issues: write: comments, working comments and labels on tickets and PRs.
- Pull requests: write: opens PRs, and posts the review task's reviews.
- Metadata: read: who may direct the factory, and who last pushed to a PR's branch.
- Checks: read and Commit statuses: read, on the target repo: the CI results a retro reads.

In asf-demo, Issues: write also files the retro tickets; a retro's agent gets a token for
that alone. Actions: write, on asf-demo only, lets the webhook receiver start the task runs with
`workflow_dispatch`, cancel a comment response a work task replaces, and read which runs are at
work.

It subscribes to the Issues, Issue comment, Pull request, Pull request review and Pull
request review comment events; Pull request's `closed` starts the retros. A PR from a fork
gets no retro: its words are untrusted, and the factory never ran on it. The labels it uses
(`agent`, `agent:plan`, `agent:implement`, `agent:review`, `agent:retro`,
`agent:input-pending`, `agent:working`, `needs-human`, `planned`) must exist in the target
repo: `gh pr create --label` fails on a missing one. A retro makes `retro` in the target repo
itself, for its retro tickets there; asf-demo needs `retro` too, for the factory's.

A retro files each proposal as a retro ticket with `agent` and `retro`: one for the target repo
there, one for the factory in asf-demo. It opens one retro PR that closes the target repo's tickets
it could make itself. `agent` that the App adds starts no triage, so a retro ticket waits for a
person's comment or task label.

A retro reads the Sandcastle logs of the runs on a PR from asf-demo's Actions artifacts, with
the workflow's own token, so it needs no App permission for them.

## Variables

asf-demo's Actions variables choose how every task runs:

- `ASF_AGENT`: `claude` (the default) or `copilot`, the CLI the agent runs on.
- `ASF_COPILOT_MODEL`: the Copilot model; unset means `auto`, Copilot's own pick.
- `ASF_EFFORT`: how hard the agent thinks, on either CLI: `low`, `medium` or `high`. Unset,
  empty or anything else means `medium`.

__ASF_EFFORT__ changes only *how much reasoning* the agent spends per run (<b>low</b>, <b>medium</b> or <b>high</b>); the task, the prompt and the CLI stay the same.

The runner enables corepack, so a target repo whose `package.json` names its `packageManager`
(pnpm, yarn) has it on PATH; the agent installs the dependencies itself.

## Routing

The webhook receiver (`web/`, on Vercel) answers GitHub at once, then routes the event in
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
