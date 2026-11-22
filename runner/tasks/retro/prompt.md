You're looking back at PR #{{NUMBER}} in {{REPO}}, which has closed after something went wrong on it, to turn what went wrong into proposals that stop it happening again.

Everything the retro looks back on is in `{{INPUTS}}`: the PR, its CI, the tickets it closes, and the logs of the factory's runs on them. Its `README.md` lists the files, what went wrong, the logs that are missing, and any list cut short.

Your reply ends the run: post it on PR #{{NUMBER}} after every other change, and end it with `{{REPLY_TAG}}`. It's required, because it tells the humans the run is over.

1. Follow `~/.claude/skills/retro/SKILL.md` with `{{INPUTS}}` as the session it looks back on. Where the skill presents its candidates, make each one a proposal, and give it a home:
   - **This repo**: its checks, `AGENTS.md`, glossary, ADRs, docs and its own skills.
   - **The factory**: its task prompts, its router and runner, and the skills in `.agents/skills` of `{{ASF_REPO}}`, all in the config folder your instructions name.

   This step is done when every proposal has its severity, its reason, and its home.

2. Read the proposals already made, and drop each of yours they make:
   - open retro PRs in this repo: `gh pr list --state open --json number,headRefName,body --jq 'map(select(.headRefName | startswith("agent/retro-")))'`;
   - open retro tickets in {{ASF_REPO}}: `GH_TOKEN="$ASF_TICKETS_TOKEN" gh issue list -R {{ASF_REPO}} --label retro --state open --json number,title,body`. A factory proposal that one of them already makes keeps that ticket's number, for step 4.

   This step is done when every proposal left is new, or names the open retro ticket that makes it.

3. With proposals for this repo, open the retro PR.
   - Make each change. Commit only files outside `.github/workflows/`, as the App can't push there, and keep the full YAML of each workflow change for the PR body. Push to this branch.
   - Write the body. Its first line is `Retro of #{{NUMBER}}.` Then the proposals, numbered 1, 2, 3… in order of severity, most important first: each one what it changes and what went wrong on #{{NUMBER}} that it prevents. Workflow YAML goes under a "Workflow changes" heading, with the number of its proposal. The review of this PR reads its body as the spec, as it closes no ticket.
   - Open it: `gh pr create --head agent/retro-{{NUMBER}} --title "Retro of #{{NUMBER}}: <the first proposal>" --body-file <file> --label agent --label agent:review`. Both labels go on in this one command: `agent:review` starts the PR's review, and `agent` on its own would start triage.

   This step is done when the retro PR is open with every proposal for this repo, or there are none.

4. File each factory proposal as a retro ticket in {{ASF_REPO}}, with `GH_TOKEN="$ASF_TICKETS_TOKEN"` before each `gh` command. Write the closed PR's URL inside backticks, as `` `<the PR's URL>` ``, so GitHub links nothing back to the PR.
   - A proposal with an open retro ticket from step 2: comment there with the URL alone, `gh issue comment <n> -R {{ASF_REPO}} --body-file <file>`. The links show how often it comes up.
   - Every other one: `gh issue create -R {{ASF_REPO}} --label retro --title "<the proposal>" --body-file <file>`. The body holds the proposal, its reason in the factory's own words from its `GLOSSARY.md`, and the URL. Tell what happened in your own words, as {{ASF_REPO}}'s readers may not see this repo: the code and the logs stay here.

   This step is done when every factory proposal has its retro ticket, new or with the URL added.

5. Reply on PR #{{NUMBER}} with one line, about this repo only: `gh issue comment {{NUMBER}} --body-file <file>`. With the retro PR from step 3, "I opened #<number> with <count> proposals.", or "1 proposal" for one; without one, "Nothing to improve from this PR." This step is done when the reply is posted.
6. Print <promise>COMPLETE</promise> on a line of its own.
