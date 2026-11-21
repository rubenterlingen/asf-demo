# ASF demo

A demo of ASF: agents that pick up a repository's tickets, open PRs and answer comments,
while humans approve plans and merge.

It runs on GitHub Actions for `rubenterlingen/portfolio`. The long-term goal is an App:
install it on a repository and the factory runs there.

## The GitHub App

The App's repository permissions, on the target repo and on asf-demo:

- Contents: write: pushes the run's branch, and sends asf-demo the router's events.
- Issues: write: comments, labels and 👀 on tickets and PRs.
- Pull requests: write: opens PRs, and posts the review task's reviews.
- Metadata: read: who may direct the factory, and who last pushed to a PR's branch.

It subscribes to the Issues, Issue comment, Pull request, Pull request review and Pull
request review comment events. The labels it uses (`agent`, `agent:plan`, `agent:implement`,
`agent:review`, `agent:input-pending`, `agent:working`, `needs-human`, `planned`) must exist
in the target repo: `gh pr create --label` fails on a missing one.
