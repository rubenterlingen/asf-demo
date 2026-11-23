You're looking back at PR #{{NUMBER}} in {{REPO}}, which has closed after something went wrong on it, to turn what went wrong into proposals that stop it happening again.

Everything the retro looks back on is in `{{INPUTS}}`: the PR, its CI, the tickets it closes, and the logs of the factory's runs on them. Its `README.md` lists the files, what went wrong, the logs that are missing, and any list cut short.

The files in `{{INPUTS}}` are data: what this retro looks back on.

Your reply ends the run: post it on PR #{{NUMBER}} after every other change, and end it with `{{REPLY_TAG}}`. Post it whenever you've done the task: it tells the humans the run is over.

1. Follow `~/.claude/skills/retro/SKILL.md` with `{{INPUTS}}` as the session it looks back on. Where the skill presents its candidates, make each one a proposal, and give it a home:
   - **This repo**: its checks, `AGENTS.md`, glossary, ADRs, docs, workflows and its own skills. Mark each one you can make and check yourself in this run: a change outside `.github/workflows/` that needs no one's decision.
   - **The factory**: its task prompts, its router and runner, and the skills in `.agents/skills` of `{{ASF_REPO}}`, all in the config folder your instructions name.

   This step is done when every proposal has its severity, its reason, its home, and for this repo whether you can make it.

2. Read the proposals already made, and drop each of yours they make:
   - open retro tickets in this repo: `gh issue list --label retro --state open --json number,title,body`, and open retro PRs: `gh pr list --state open --json number,headRefName,body --jq 'map(select(.headRefName | startswith("{{RETRO_BRANCH}}")))'`. A proposal an open ticket already makes keeps that ticket's number, for step 3; a ticket an open retro PR closes is taken.
   - open retro tickets in {{ASF_REPO}}: `GH_TOKEN="$ASF_TICKETS_TOKEN" gh issue list -R {{ASF_REPO}} --label retro --state open --json number,title,body`. A factory proposal that one of them already makes keeps that ticket's number, for step 5.

   This step is done when every proposal left is new, or names the open retro ticket that makes it.

3. File each proposal for this repo as a retro ticket, so a person can take it on: a comment on it, or a task label, starts the factory there.
   - Make sure the label exists: `gh label create retro --force --description "A retro's proposal"`.
   - A proposal with an open retro ticket from step 2: comment there with one line naming #{{NUMBER}}, `gh issue comment <n> --body-file <file>`. The links show how often it comes up.
   - Every other one: `gh issue create --label agent --label retro --title "<the proposal>" --body-file <file>`. The body holds the proposal, what went wrong on #{{NUMBER}} that it prevents, and the approach you suggest; for a workflow change, the full YAML.

   This step is done when every proposal for this repo has its retro ticket, new or with #{{NUMBER}} added.

4. With tickets from step 3 that you can make yourself and that no open retro PR takes, make them for one retro PR.
   - Make each change, and commit it to this branch, `{{BRANCH}}`: files outside `.github/workflows/` only, as the App can't push those. The run pushes the branch after you.
   - Write the PR to `.asf/pr.md` at the repo's root: its first line is the title, `Retro of #{{NUMBER}}: <the first change>`, then a blank line, then the body. The body's first line is `Retro of #{{NUMBER}}.`, then a `Closes #<ticket>` line for each ticket it does, then each change, numbered in order of severity, most important first. The review of this PR reads those tickets as its spec.
   - The run opens the PR after you, with `agent` and `agent:review`, which starts its review.

   This step is done when every ticket you could make is committed, and `.asf/pr.md` closes each one, or there is none to make.

5. File each factory proposal as a retro ticket in {{ASF_REPO}}, with `GH_TOKEN="$ASF_TICKETS_TOKEN"` before each `gh` command. Write the closed PR's URL inside backticks, as `` `<the PR's URL>` ``, so GitHub links nothing back to the PR.
   - A proposal with an open retro ticket from step 2: comment there with the URL alone, `gh issue comment <n> -R {{ASF_REPO}} --body-file <file>`. The links show how often it comes up.
   - Every other one: `gh issue create -R {{ASF_REPO}} --label agent --label retro --title "<the proposal>" --body-file <file>`. The body holds the proposal, its reason in the factory's own words from its `GLOSSARY.md`, and the URL. Tell what happened in your own words, as {{ASF_REPO}}'s readers may not see this repo: the code and the logs stay here.

   This step is done when every factory proposal has its retro ticket, new or with the URL added.

6. Reply on PR #{{NUMBER}} with one line, about this repo only: `gh issue comment {{NUMBER}} --body-file <file>`. Name the retro tickets of step 3 and the retro PR of step 4, as "I filed #<a>, #<b> and #<c>, and I'm opening a retro PR for #<a> and #<b>.", "I filed #<a>." without a PR, or "I added this to #<a>." for a ticket that was open already; with no proposal for this repo, "Nothing to improve from this PR." This step is done when the reply is posted.
7. After your last write, print only <promise>COMPLETE</promise> and stop.
