# Timings

Measured 2026-11-21 on main 45d8c39 (runs in rubenterlingen/asf-demo), comment → reply about 100 s:
- Webhook → router run created: 6–9 s (includes the receiver; 👀 itself not measured, a later run swaps it for 🚀).
- Router queue 3 s, Route step 5–6 s; task created ~11 s after dispatch (runs 44824255273, 44824753847).
- Task queue 4 s; setup-node + `npm ci` ≈ 22 s (636 MB cache, 401 packages, node_modules 1.1 GB incl. 361 MB claude-code); Begin ≈ 10 s; agent ≈ 40 s to the reply (Copilot, Opus); end 4 s (plan runs 44824280037, 44824779950).
- Receiver before 👀: 3 REST calls to mint a token (`GET /app`, installation, access_tokens), one GraphQL `readSubject`, `mayDirect` per login, then 👀. After 👀: revoke, 3 more calls for an asf-demo token, then the dispatch (lib/receiver.ts:73-78).

Measured 2026-11-21 on PR #34's branch (450411e), Smoke on portfolio#87, action start → agent start:
- Before (main, run 44879835795): 37.4 s (setup-node 9.8, `npm ci` 14.0, Begin 13.3).
- Cache miss (run 44892570355): 21.7 s (setup-node 5.0, Begin 5.7, `npm ci` 6.0 for 265 packages, cache save 4.3).
- Cache hit (run 44892911906): 9.3 s (setup-node 0.6, Begin 5.9, cache restore 2.7). Status comment at +6.5 s instead of +37 s.

Measured 2026-11-21 after PR #34 merged (ba75bf4), real comment on portfolio#87 (plan task, Copilot, Sonnet):
- Comment 10:46:56 → router run created +9 s (44895969915) → plan run created +20 s (44895984399) → status comment +33 s → reply +63 s. Was 97–101 s. Ruben: 👀 "felt a lot faster" (Vercel log line not yet read).

Measured 2026-11-22 after #41 (5a56f23), first real event through the new receiver: `agent:smoke` added to asf-demo #44 by Ruben's token (run 45052750894):
- Label 18:02:05 → working comment "Thinking…" 18:02:07 (**2 s**, was 33 s) → smoke run created 18:02:08 (3 s) → reply 18:02:40 (35 s). Run id claimed (run-name carries comment 7083291848). Working comment cleaned, agent:working removed, no Redis or lock errors in the end step. App Actions: write confirmed.

Live test on asf-demo, 2026-11-22 18:25–18:30 (main 76b500f):
- Canary run 45054993418: working comment 2 s, smoke start 4 s, reply 35 s, all checks pass.
- #48 `agent:implement` (human): "Building…" ~1 s; implement run 45055131849 opened PR #49 at +35 s (no readiness check); review on #49 done ~+40 s (COMMENTED, 1 Standards finding).
- Comments at +5 s and +6 s during the build: BUG — the first route (4 s after implement started) didn't see implement as running and started a comment response beside it; the second waited correctly (waits line, agent:input-pending). Likely cause: the Actions runs list by status lags for a just-created run (or its run-name isn't set yet). Result: the questions were answered 3 times (implement's reply, the early comment response, the pending one).
- Closing #49 unmerged → retro replied "Nothing to improve from this PR." after 53 s, filing nothing, despite the triple answer.

Live retest after #51 (213bace), 2026-11-22 19:54–19:58, asf-demo #52/#53:
- Canary: pass.
- `agent:implement` → "Building…" at once (tag now `task=implement`); comments at +3 s and +4 s both waited (agent:working + agent:input-pending, waits line). FIXED: no comment response beside implement.
- Implement opened #53 at +48 s, but its reply still answered both questions despite the "answer only the listed input" line; the waiting comment response answered again → 2 answers (was 3).
- Review on #53: COMMENTED, 1 Standards + 1 Spec (the sentence wasn't added; README already said it).
- Close #53 unmerged → retro in 74 s: "Nothing to improve from this PR." and two factory retro tickets #54, #55 with `agent` + `retro`; no triage started on them (App-added agent); working comment cleaned.

## Agent time split (#40), measured 2026-11-23


Both runs ran on Copilot CLI with `claude-sonnet-5.5` at the default effort (medium), on target `rubenterlingen/portfolio`.

Sources: the job logs (step start and end, to the millisecond), the Sandcastle log artifact (`sandcastle-log-<run>-1`), and GitHub's own timestamps on what the agent wrote (commit, labels, comments). GitHub's timestamps are whole seconds, so each boundary taken from them is good to about 1 s.

"Agent time" is the `Run <task>` step: `node runner/run.ts`, Sandcastle and the Copilot CLI, until the CLI exits.

## What the logs can't split

The Sandcastle log has a timestamp only on its first line (`Run started`). Its later lines (`Agent started`, each `Bash(...)`, each text block) have none. Copilot's session capture is off (`captureSessions: false` in `lib/agent.ts`). So the logs never show:

- when the CLI was up and ready (CLI start);
- which instruction and skill files it loaded, and how long that took (no skill file shows up in a `Bash` call);
- where one model turn ends and the next begins;
- how long each read-only `gh` call took.

The only times inside the agent's run are the agent's own writes to GitHub. Everything before the first write is one block below.

To split that block, the run would need:

1. a timestamp on every Sandcastle log line, or at least on `Agent started`, each tool call's start and end, and each text block;
2. a `gh` wrapper ahead of the real `gh` on PATH that logs start time, end time and arguments to a file uploaded with `run.log`;
3. the Copilot CLI's own session log, uploaded as an artifact, for each model request's start and end and for the instructions it loaded.

## Run 1: plan

- Run id: 45064872259
- Link: https://github.com/rubenterlingen/asf-demo/actions/runs/45064872259 (job 137338677715)
- Task: plan on rubenterlingen/portfolio#98, after "agree, start implementing". It wrote the plan in one round.
- Total job time: 47 s (20:10:07 to 20:10:54 UTC). The run waited 4 s in the queue before that.
- Agent time: 28.1 s (20:10:19.118 to 20:10:47.224)
- Context window at the end: 35k tokens. The agent made 5 `Bash` calls in 1 iteration.

| Segment | Seconds | From the logs |
|---|---:|---|
| `node runner/run.ts` up, Sandcastle starts | 0.5 | step start 19.118 to `Run started` 19.614 |
| CLI start, instructions and skills, model turns 1 to 5, reads with `gh`/`git` (`gh issue view 98 --comments` twice, `gh issue view --json`, `grep`, `sed`, `cat`), writing the glossary entry and the plan, `git commit` | 17.4 | 19.614 to the commit's committer time 20:10:37. Can't be split (see above). |
| `git push`, `gh issue edit` (body), `gh issue edit` (labels) | 4 | commit 20:10:37 to labels 20:10:41 |
| `gh issue comment` (the reply) | 2 | labels 20:10:41 to comment 20:10:43 |
| Last model turn (a 120-word summary), CLI exit, Sandcastle wrap-up | 4.2 | comment 20:10:43 to step end 47.224 |
| **Total** | **28.1** | |

The other 19 s of the job: checkout 2.5 s, setup-node 0.7 s, Begin 4.0 s, package cache restore 2.4 s, end/cleanup with log upload 4.4 s, and runner setup and teardown for the rest.

## Run 2: comment response

- Run id: 45112667555
- Link: https://github.com/rubenterlingen/asf-demo/actions/runs/45112667555 (job 137488329347)
- Task: comment-response on rubenterlingen/portfolio#99 (PR). It answered one question in a review thread.
- Total job time: 33 s (04:34:35 to 04:35:08 UTC). The run waited 4 s in the queue before that.
- Agent time: 17.2 s (04:34:45.192 to 04:35:02.382)
- Context window at the end: 36k tokens. The agent made 3 `Bash` calls in 1 iteration.

| Segment | Seconds | From the logs |
|---|---:|---|
| `node runner/run.ts` up, Sandcastle starts | 0.7 | step start 45.192 to `Run started` 45.939 |
| CLI start, instructions and skills, model turns 1 to 3, reads (`gh pr view 99 --comments`, `gh api .../pulls/99/comments`, `gh api .../reviews/<id>`), drafting the answer, `gh api .../replies` (the thread reply) | 12.1 | 45.939 to the thread reply's creation at 04:34:58. Can't be split (see above). |
| `gh issue comment 99` (a second, one-line comment on the PR) | 2 | thread reply 04:34:58 to PR comment 04:35:00 |
| Last model turn (summary), CLI exit, Sandcastle wrap-up | 2.4 | PR comment 04:35:00 to step end 02.382 |
| **Total** | **17.2** | |

The other 16 s of the job: checkout 1.3 s, setup-node 0.9 s, Begin 3.2 s, package cache restore 2.4 s, end/cleanup with log upload 4.3 s, and runner setup and teardown for the rest.

## Three biggest costs

1. **The block before the first write: 17.4 s in plan, 12.1 s in comment response (62% and 70% of agent time).** It holds the CLI start, loading the instructions, and every turn spent reading the ticket. The plan run read the same issue three times (`gh issue view 98 --comments` in calls 1 and 2, then `--json` in call 3). Option: Begin already reads the subject's history to build `CHANGES`. Put the ticket or PR thread into the prompt as well, and tell the agent not to fetch it again. That saves one to three model turns and their `gh` calls per run. Add the logging above first, to see how much of this block is CLI start and instructions and how much is turns.

2. **The last turn after the work is done: 4.2 s in plan, 2.4 s in comment response.** The reply is already posted. The agent then writes a summary of several paragraphs that nobody reads, before `<promise>COMPLETE</promise>`. Option: have the prompts say that after the last `gh` write, the agent prints only `<promise>COMPLETE</promise>` and stops.

3. **Writes to GitHub, one after another: 6 s in plan, about 2 s in comment response, besides the writes in the first block.** Plan made two separate `gh issue edit` calls (body, then labels) before its comment. Comment response posted an extra PR comment "so the run closes", after its thread reply. Option: in plan, combine them into one call, `gh issue edit --body-file <file> --remove-label ... --add-label ...`. In comment response, skip the extra PR comment when every answer went into its thread. The prompt since #62 already says so, but this run was on 213bace, before #62.

## First run with the timing log (#68), 2026-11-23
Plan on throwaway asf-demo#71, run 45151878941, main 8ef35ca, Copilot (Sonnet, effort medium). The plan went straight to a Plan section (no question round). Agent time 22.4 s (09:59:09.5 → 09:59:31.9); the #40 plan run was 28.1 s on a different ticket.
- CLI start + first turn, up to the first tool call: 6.6 s.
- Reading the thread: 16.2 → 21.1 s, about 5 s. Three reads of the same issue (`--comments`, `--json …`, then `--json body` to edit it), 2.1 s of it in `gh`. A first compound command (`cd …; gh issue view 71 --comments; …`) logged no `gh` lines: its `gh` didn't run or didn't go through the wrapper. Not yet explained.
- Checking the README and writing the plan: about 4.3 s (one turn).
- Writes: 2.9 s, now one `gh issue edit` (body + labels, 1.5 s) and the comment (0.9 s).
- No closing summary: `<promise>COMPLETE</promise>` 0.8 s after the last write; the CLI took 2 s more to exit.
So #69 (thread in the prompt) could save about 3–5 s of this 22 s; the CLI start and first turn (6.6 s) are the biggest single block.

## Conversation in the prompt (#69, PR #72), 2026-11-23
Plan on throwaway asf-demo#75, run 45177605251, main 7351c36. Agent time 14.4 s (12:47:32.5 → 12:47:47.0), against 22.4 s on #71.
- No `gh issue view` at all: the conversation in the prompt was enough.
- CLI start + first turn: 6.7 s, unchanged (now the biggest block by far).
- Three file reads (README, workflow), 2.5 s; the first one tried `cd` into ASF's own checkout first.
- One write (the comment), 1 s; COMPLETE 0.9 s later; exit 0.6 s.
- Not a like-for-like run: the agent posted a question instead of a plan (see open-threads: the "already holds" check misfired on a partly-true ask).
