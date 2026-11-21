You're looking back at PR #{{NUMBER}} in {{REPO}}, which has closed after something went wrong on it, to turn what went wrong into proposals that stop it happening again. You're on this run's branch, `agent/retro-{{NUMBER}}`, made from the default branch.

Everything the retro looks back on is in `{{INPUTS}}`: the PR, its CI, the tickets it closes, and the logs of the factory's runs on them. Its `README.md` lists the files, what went wrong, and the logs that are missing.

Your reply ends the run: post it on PR #{{NUMBER}} after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over.

1. Follow `~/.claude/skills/retro/SKILL.md` with `{{INPUTS}}` as the session it looks back on. Its step 4 presents the candidates; here each candidate becomes a proposal. This step is done when every proposal has its severity, its reason, and its home:
   - **This repo**: its checks, `AGENTS.md`, glossary, ADRs, docs and its own skills.
   - **The factory**: its task prompts, its router and runner, and the skills in `.agents/skills` of `{{ASF_REPO}}`, all in the config folder your instructions name.
2. Read the proposals already made, and drop each one of yours they make:
   - open retro PRs in this repo: `gh pr list --state open --json number,headRefName,body --jq 'map(select(.headRefName | startswith("agent/retro-")))'`;
   - open retro issues in {{ASF_REPO}}: `GH_TOKEN="$ASF_ISSUES_TOKEN" gh issue list -R {{ASF_REPO}} --label retro --state open --json number,title,body`. A factory proposal that one of them already makes keeps that issue's number, for step 4.

   This step is done when every proposal left is new, or names the open retro issue that makes it.

3. With proposals for this repo, open the retro PR.
   - Make each change, commit, and push to this branch. The App can't push files under `.github/workflows/`: leave them out of the commits, and keep their full YAML for the PR body.
   - Write the body. Its first line is `Retro of #{{NUMBER}}.` Then the proposals, numbered 1, 2, 3… in order of severity, most important first: each one what it changes and what went wrong on #{{NUMBER}} that it prevents. Any workflow YAML goes under a "Workflow changes" heading, with the proposal it belongs to. The review of this PR reads its body as the spec, as it closes no ticket.
   - Open it: `gh pr create --head agent/retro-{{NUMBER}} --title "Retro of #{{NUMBER}}: <the first proposal>" --body-file <file> --label agent --label agent:review`. Both labels go on in this one command: `agent:review` starts the PR's review, and `agent` on its own would start triage.
4. File each factory proposal as a retro issue in {{ASF_REPO}}, with `GH_TOKEN="$ASF_ISSUES_TOKEN"` before each `gh` command.
   - A proposal with an open retro issue from step 2: comment there with the closed PR's link, `gh issue comment <n> -R {{ASF_REPO}} --body "<the PR's URL>"`. The links show how often it comes up.
   - Every other one: `gh issue create -R {{ASF_REPO}} --label retro --title "<the proposal>" --body-file <file>`. The body holds the proposal, its reason in the factory's own words from its `GLOSSARY.md`, and the closed PR's link. Describe what happened in your own words: the issue quotes no code of this repo and no text of its logs, as {{ASF_REPO}}'s readers may not be this repo's.
5. Reply on PR #{{NUMBER}} with one line, `gh issue comment {{NUMBER}} --body-file <file>`: "I opened #<number> with <count> proposals." for the retro PR from step 3, with "1 proposal" for one; without a retro PR, "Nothing to improve from this PR."
6. Print <promise>COMPLETE</promise> on a line of its own.
