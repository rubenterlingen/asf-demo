# ASF test suite audit: what can be cut

Read-only audit of `/home/user/asf-trust` at `origin/main` (detached). Nothing was edited.

**Facts that differ from the brief**

- `test/` is 11,363 lines: 10,333 lines of `.ts` plus 1,030 lines of snapshots in `test/snapshots/`. `lib/` is 7,663 lines.
- The suite runs on `node --test` and coverage comes from `c8` (`npm run coverage`), not vitest. I ran c8 into the scratchpad: 337 tests, 4m18s, 98.31% of lines and 90.24% of branches in `lib/`.

**How I checked the cuts.** I ran the whole suite twice under c8. The second run skipped the 21 candidate tests, using `--test-skip-pattern`, so no file changed. 316 tests passed. Both runs hit the same 7,717 statements, so no line in `lib/` or `runner/` lost coverage. A strict diff of branch ranges flagged 5 ranges in `lib/router.ts` and `lib/run-log.ts`. I looked at each one: the lines are still hit (router.ts:255 went from 43 hits to 37, router.ts:476 from 4 to 2, run-log.ts:77 from 990 to 991). These are artefacts of how V8 merges blocks with the same count, not lost branches. The skipped tests are marked **[cov-checked]** below. Fixtures are in `…/scratchpad/cov/{base,cut}/coverage-final.json`, the skip list is in `…/scratchpad/skips.txt`, and the compare script is `…/scratchpad/cmp.mjs`.

**"Skip, code goes away"** marks tests whose behaviour lives in `lib/router.ts`, `lock.ts`, `runs.ts`, `chain.ts` or `outbox.ts`. That includes tests in other files that check router decisions, the subject lock, newer runs and working-comment sweeps, the chain guard and retries, and outbox posting (replies, labels, body, PR file, retro tickets). I propose no cuts in those tests. I only note duplicates inside them, which may help when the orchestrator's tests are written.

## Summary

| File | Lines now | Est. lines saved (keeps coverage) | Optional more | Code-goes-away (not counted) | Confidence |
|---|---:|---:|---:|---:|---|
| test/job.test.ts | 2,195 | ~185 | ~150 (prompt prose) | ~900 | High for cuts, medium for merges |
| test/router.test.ts | 1,690 | 0 | – | 1,690 (whole file) | – |
| test/support/fake-github.ts | 1,411 | ~40 | – | ~25 | High |
| test/retro.test.ts | 940 | ~65 | ~25 | ~170 | Medium-high |
| test/live-test.test.ts | 854 | ~25 | – | – | Medium |
| test/receiver.test.ts | 488 | ~37 | – | ~200 | High (dead test), medium |
| test/support/world.ts | 480 | 0 (gains ~15 from helpers) | – | `route()` goes | – |
| test/support/fake-jira.ts | 440 | ~22 | – | – | High |
| test/jira.test.ts | 380 | ~0 | – | ~30 (begin/finish copy) | – |
| test/canary.test.ts | 347 | ~20 | – | ~45 (Redis checks) | Medium |
| test/conversation.test.ts | 279 | ~50 | – | ~30 | Medium-high |
| test/snapshots/*.txt | 1,030 | ~152 | – | ~ (pause/retries) | Medium-high |
| test/support/conversation.ts | 228 | ~2 | – | – | High |
| test/support/fake-claude.ts | 186 | 0 | – | – | – |
| test/adf.test.ts | 175 | 0 | – | – | – |
| test/support/fake-redis.ts | 95 | 0 | – | 95 (goes with lock.ts) | – |
| test/tracker.test.ts | 60 | 0 | – | – | – |
| test/run-log.test.ts | 37 | ~12 | – | – | High |
| **Total** | **11,363** | **~610** (≈460 .ts + ≈150 snapshot) | **~175** | **~3,200** | |

Most of the possible shrinkage comes with the orchestrator rewrite, not from cutting tests now. `router.test.ts`, the lock and routing half of `receiver.test.ts`, about 900 lines of `job.test.ts`, and the router-only fakes add up to roughly 3,200 lines that go when that code goes. Cutting without that rewrite saves about 610 lines, or 785 with the optional prompt-prose trim.

---

## test/job.test.ts (2,195 lines)

### 1. Duplicates

| Cut / merge | Covered by | Keep and why | Save |
|---|---|---|---|
| `a task's max-iterations caps how often the agent is asked` (934) **[cov-checked]** | `implement runs its own prompt… with 5 iterations` (1017), `comment response… (3 iterations)` (1066), `plan… 3 iterations` (1136), and :366 | Keep the workflow tests: they check the cap as each workflow passes it, and this test passes it by hand | 8 |
| `comment response answers each input once, where it was asked…` (1105) **[cov-checked]** | Same setup as `comment response runs its own prompt on a PR…` (1066) | Merge its assertions into 1066 | ~14 |
| `review's spec is the plan with the PR's later instructions…` (1711) **[cov-checked]** | Same setup as `review runs its own prompt on a PR…` (1528) | Merge into 1528 | ~12 |
| `a prompt gets only the arguments its template references: review's…` (1615) **[cov-checked]** | Same review job as 1528 | Merge the one `doesNotMatch(log, /was provided but not referenced/)` into 1528 | ~11 |
| `on Copilot the agent reads files outside the checkout…` (1224) **[cov-checked]** | Same setup as `with ASF_AGENT=copilot a task runs on Copilot CLI…` (1207) | Merge the `read:` scenario and its assertion into 1207 | ~10 |
| `a review on a PR is human input too` (611) **[cov-checked]** | `an approval or a change request with no body is input…` (624) already checks the `new review` line | Fold one commented review with a body into 624's list | ~10 |
| `gh on the agent's PATH passes its stdin…` (1654) | Same `gh` scenario as `the run log has a timestamp on every line…` (1630) | Optional merge; both assert on the same log | ~8 |

Not a duplicate, though cutting it loses no coverage: `every reply of a run carries one tag…` (384) **[cov-checked]**. It is the only test that checks a tag's `startedAt` falls between the input and the reply, which :417 relies on. Keep it.

### 2. Dead or near-dead

- `lib/` has no reaction (👀) code at all: `grep -rn "eyes\|reaction" lib runner` finds nothing. These assertions can't fail: `input.reactions` at :58, :587 and :683, and `review.reactions` at :621.
- These assertions are left over from the 👀 feature and are trivially true: `assert.equal(input.author, "ruben")` at :824, :1473, :1491, :1525 and :1903; `assert.equal(inputs.length, 2)` at :804; `assert.equal(comments.length, 150)` at :1013. About 12 lines, and the unused `input` variables can go with them.
- `every prompt that shows the conversation has its placeholder…` (2157). The `doesNotMatch(text, /headed|header|may not direct/)` check guards a prompt format that is gone. It is near-dead, but cheap.

### 3. Shared setup (about 100 lines)

- `world.branch("agent/7"); world.gh.addSubject(8, "pr", "agent/7")` appears 23 times. A `factoryPr()` helper saves about 23 lines.
- "Log, job with `{ workflow, claude: { promptLog: log, complete: false } }`, begin, run, `readFileSync(log)`" appears in about 13 tests. `planPrompt()` at :2019 already does this, but only for plan. Generalising it to `promptOf(number, workflow)` saves about 50 lines.
- "`const log = …prompts.txt`; `world.job({ number, claude: { promptLog: log } }).all()`; `lastChanges(log)`" appears 17 times. A `changesSeen(number, opts)` helper saves about 30 lines.

### Optional: the prompt-prose tests (about 150 lines, low confidence)

These tests check sentences of `runner/tasks/*/prompt.md` with long regexes: 1017 implement (48 lines), 1066 (38), 1105 (30), 1136 plan (44), 1181 triage (25), 1528 review (27), 1711 (19), 1826 triage on a PR (18). They catch wording changes, not `lib/` behaviour, and cover no unique lines.

The checks that hold for every prompt are already in the static tests 1674 and 2157: no ticket tracker and no git-host writes. That makes the per-prompt `doesNotMatch(prompt, /gh issue/)` checks duplicates. One rendered-prompt test per task could keep its first line, its iteration count and `doesNotMatch(/\{\{/)`. Whether the rest should go is the owner's call: these tests are the only guard on the prompts' contracts.

### Skip, code goes away (about 900 lines)

- **Outbox** (`lib/outbox.ts`): 133, 164, 188 (PR from `.asf/pr.md` through `readPrFile`), 221, 256, 278, 319, 339, 1406, 1430, 1441, 1591, 80 (`.asf/review.md`).
- **Runs, working comments, newer runs** (`lib/runs.ts`): 480, 500, 519, 533, 547, 562, 573, 643, 663, 691, 703, 731, 748, 760, 771, 807, 1459, 1476, 1494, 1514, 1770, 1783.
- **Router in process, retries, chain** (`router.ts`, `chain.ts`): 592, 1797, 1845, 1858, 1872, 1892, 1906, 1924, 1936, 1951, 1968, 1982, 2001.
- Duplicates inside this group, for whoever writes the orchestrator's tests:
  - 1892 `a run that fails tries again…` **[cov-checked]** is covered by 500 `a failed run hands its working comment to its retry…`.
  - 1845 duplicates 643, both "an interruptible run leaves pending input".
  - 1514 nearly duplicates 519, both "stopped by new input posts nothing".
  - 1783 nearly duplicates 663, both "the newer run in the group replies".

## test/router.test.ts (1,690 lines): skip, code goes away

The whole file tests `lib/router.ts`, `runs.ts`, `chain.ts` and `lock.ts`. I propose no cuts. These overlaps with other files are worth knowing when the orchestrator's tests are written:

- `human input starts a comment response` (112) overlaps receiver.test:56 and conversation.test:38.
- `agent:review on a PR starts a review, and every later push…` (1092) is the same as receiver.test:340 `a push to a factory PR with agent:review…`, which checks a human's push and the App's push.
- `agent:implement on a ticket starts implement…` (63) and `the working comment's tag names its task` (269) overlap receiver.test:83.
- The chain guard tests (727, 1149, 1194) overlap conversation.test:244 (`pause`) and conversation.test:188 (`retries`).
- `a failing task tries again until the chain guard…` (1194) overlaps job.test:500.
- The `begin()` and `finish()` helpers (:36–60) and `started()` (:25) are copied into jira.test.ts (:58–90) and retro.test.ts (:21). When the harness is rewritten, put one copy in `world.ts`.

## test/retro.test.ts (940 lines)

Every retro-gate test goes through `world.route()`, which calls `routeEvent`, so its harness changes with the router. The gate itself, `retroGate` and `retroSignals` in `lib/retro.ts`, stays, so these findings still apply.

### 1. Duplicates

| Cut | Covered by | Save |
|---|---|---|
| `a factory PR whose runs all went well starts no run` (95) **[cov-checked]** | Every `NO_SIGNALS` case (152–162) arranges `factoryPr()` and asserts the same "nothing went wrong", so the baseline is implied | 8 |
| `any PR from under agent/retro- is a retro PR…` (841) **[cov-checked]** | `a retro PR never gets a retro…` (350). Both test the `branchPrefix: RETRO_BRANCH` prefix (`lib/tasks.ts:158`). Keep 350; it also covers the label route | 8 |
| `a retro that fails on its last try says agent:retro tries again…` (760) **[cov-checked]** | The last-try reply is checked by 922; the retry after `agent:retro` is checked by 385 `after a failed retro, agent:retro tries again` | 15 |
| `a human's PR without factory runs gets a retro from a review by someone who works in the repo` (826) **[cov-checked]** | The `SIGNALS` rows "a contributor's review that requests changes" and "a person's review with an inline comment" (165–186). `retroSignals` doesn't tell a factory PR from a human one for reviews | 14 |

### 2. Dead or near-dead

None found.

### 3. Shared setup

- The "review with an inline comment" arrange (push onto `review.comments`, then pop the issue comment) appears 6 times: :117, :146, :193, :234, :499, :833. `FakeGitHub.inlineComment()` already does this, and only live-test uses it. Saves about 15 lines.
- `started()` (:21) is a copy of router.test's and jira.test's. About 5 lines.
- Optional: the prompt-prose test 687 (about 25 lines), on the same terms as in job.test.

### Skip, code goes away (about 170 lines)

- 442 and 624 (PR and retro tickets from the outbox), 666 (outbox placeholder).
- 740 and 922 (retry and chain).
- 400 (`a retro is at work`, `runs.ts`), 365 (`hasDone` in the router).
- 442 `a retro's end pushes its branch and opens the retro PR…` **[cov-checked]** is covered by 476 (retro branch from main) and 624 (retro PR body and reply). Fold its title, base and label assertions into 624 when that test is rewritten.

## test/live-test.test.ts (854 lines)

### 1. Duplicates

- `comments that wait without agent:input-pending fail the pass` (735) **[cov-checked]**. `a comment response beside implement fails the pass` (611) already asserts the same row, `agent:input-pending while the comments wait: fail: never added`. Cut 735 (11 lines). Medium confidence: the two faults reach the row in different ways, but `lib/live-test.ts` loses no line.
- 625 and 782 both assert the `No reply on the PR itself from the thread's run` row, but each has its own main check. Keep both.

### 2. Dead or near-dead

None found.

### 3. Shared setup

- `liveTest()` (:463–496) is nearly the same as canary.test's `canary()` (:142–175), and `row()` is close to canary's `row()`. A shared `runBin(script, env)` in `test/support/` saves about 15 lines here and 15 in canary.
- The `factory()` player (about 330 lines) is the fixture that every test needs. No saving.

## test/receiver.test.ts (488 lines)

### 1. Duplicates

- `any PR's close is routed, whoever closes it; a retro PR's ends there` (363) **[cov-checked]**. It duplicates retro.test:301 (a visitor's close) and retro.test:350 (a retro PR). The webhook parsing of `pull_request closed` is also exercised by conversation.test's `talk.close()`. Save about 16 lines. It asserts router decisions, so it could equally be treated as skip.
- `a push to a factory PR with agent:review starts a review…` (340) is the same as router.test:1092. Skip, code goes away.

### 2. Dead or near-dead

- `a human's comment and label get no 👀, on the input or on the subject` (299) **[cov-checked]**. It can't fail, because `lib/` has no reaction code. Cut it (about 15 lines).
- `assert.deepEqual(pr.reactions, [])` (:360) and the "no 👀" in 265's title are also dead.

### 3. Shared setup

`deliver()`, `webhook()`, `commented()` and `labeled()` are fine. `test/support/conversation.ts:deliver` signs webhooks the same way; sharing a `signedWebhook()` helper would save about 8 lines.

### Skip, code goes away (about 200 lines)

- Lock and Redis (`lock.ts`): 109, 143, 394, 411, 438, 460.
- Run starts and working-comment claims (router and runs): 56, 83, 185, 241, 379, 426, 477.

## test/jira.test.ts (380 lines)

- Duplicates and dead tests: none worth cutting. `lib/jira.ts` is only 90% covered, so this file is lean, not padded.
- Shared setup: `begin()` and `finish()` (:58–90) copy router.test's. Move them to `world.ts` with the router rewrite (about 30 lines, skip).
- `the receiver takes Jira's webhook only…` (95) builds three requests by hand. A small `post(body, config)` helper saves about 6 lines.

## test/canary.test.ts (347 lines)

- Duplicates and dead tests: none.
- Shared setup: `canary()` and `row()` as in live-test (about 20 lines).
- **Likely goes with `lock.ts`:** the canary's "No Redis error in the smoke run's log" check exists only because the end step releases a Redis lock. 254, 322 and 335 (about 45 lines), plus the Redis row in 198 and 243, go when Redis does. `lib/canary.ts` also imports `ownerRunId` from `runs.ts`.

## test/conversation.test.ts (279 lines) and test/snapshots/

The snapshots confirm each overlap below: I diffed them.

| Cut | Covered by | Save (.ts + snapshot) |
|---|---|---|
| `a plan round: a question, an answer, the plan` (47) **[cov-checked]** | `an answer that says go` (60). `plan-round.txt` differs from `plan-go.txt` only in the scripted text; the factory does the same | 13 + 65 |
| `a review: findings on their lines and a summary` (149) **[cov-checked]** | `fix 1 and 3` (166). `review.txt` is the first frame of `fix-1-and-3.txt` | 17 + 25 |
| `triage on a PR leaves a review at work to itself` (126) **[cov-checked]**, or 115 | `triage on a PR with nothing to do says so` (115). The two snapshots differ only in the scripted reply; `addRun` changes nothing a person sees, and job.test:1826 checks the prompt's runs-at-work line | 12 + 23 |
| `a PR that closes with nothing gone wrong gets no retro` (270) **[cov-checked]** | retro.test:152 (`NO_SIGNALS`) and :72 | 10 + 39 |

- Skip, code goes away: 188 (`retries`), 201 (`dropped-retry`) and 244 (`pause`, the chain guard). Every scenario in this file goes through the receiver and the router, so the harness (`support/conversation.ts`, `settle()`) is rewritten with the orchestrator.
- `support/conversation.ts`: the `merge` option of `close()` (:77) is never passed `false` (about 2 lines).

## test/run-log.test.ts (37 lines)

- `a run log of work the agent was allowed to do has no permission denials` (27) **[cov-checked]**. The positive test (6) already mixes in lines that are not denials and checks they are filtered out. live-test.test:532 also checks `pass: 8 logs`. Cut it (12 lines).

## test/adf.test.ts (175 lines), test/tracker.test.ts (60 lines)

Nothing to cut. `lib/adf.ts` has only 74% branch coverage, so this file would need more tests, not fewer.

## test/support/fake-github.ts (1,411 lines): unused endpoints and helpers

I checked each GraphQL operation in the fake against the `query` and `mutation` names in `lib/` and `runner/`, and each REST route against the paths `lib/` calls (`grep -rhoE` on path literals and `issuePath()` users). I matched each public helper against its users in `test/` with `grep -rlE "\.<name>\b"`.

- **Dead (about 40 lines, high confidence).** All the reaction machinery, which nothing in `lib/` calls:
  - `case "AsfAddEyes"` (:1183–1191) and `case "AsfRemoveEyes"` (:1192–1198);
  - `findReactable()` (:522–530);
  - `type Reaction` (:32), the `reactions` fields on `Comment` (:44) and `Subject` (:101) and their initialisers (:263, :502);
  - `GraphView.groups` (:1225–1229) and the two `reactionGroups:` (:1241, :1375). `lib/` never reads `reactionGroups` or `viewerHasReacted`.

  Removing these breaks only the dead test assertions listed above.
- **Used only by router.test.ts, so they go with the router (about 25 lines):** `threadWorking()` (:451), `threadReplies()` (:463), `failRunReads`. `unlistedRuns`, `startsWithoutRunId` and `unlistsQueuedRuns` are also used only by router.test and the routing half of receiver.test and job.test.
- Every other REST route and GraphQL operation (`AsfSubject`, `AsfLabeled`, `AsfRetroSources`, `AsfTicketHistory`, `AsfClosing`, `AsfMore*`) is called by `lib/`, and every other public helper has a user.

## test/support/fake-jira.ts (440 lines): unused endpoints and helpers

About 22 lines are dead (high confidence):

- `calls` (:62, and the push at :238) is recorded but no test reads it. The `.calls` hits in router.test.ts are `mock.calls`, not this field.
- `GET /user` with `groups` (:268–279) and `JiraUser.groups` (:22, :96): `lib/jira.ts` never calls `/user`; it uses `/myself`.
- The 403 stubs for `/user/permission/search` and `/role` (:266–267): nothing calls them. A wrong call would get the default 404 anyway.
- `JiraIssue.done` (:48) is never set to true, so `!i.done` (:295) and the `"done"` status category (:420) never take their other branch. Drop it, or add the closed-ticket test it was meant for.

Every other helper (`addIssue`, `addUser`, `comment`, `setLabels`, `replies`, `working`, `tagOf`, `delivery`, `webhookIssue`, `userOf`, `writes`) is used in jira.test.ts.

## test/support/world.ts, fake-claude.ts and fake-redis.ts

- `world.ts`: every helper has a user. `route()` (:177) calls `routeEvent` and goes with the router. The `begin()` and `finish()` copies mentioned above belong here.
- `fake-claude.ts`: every scenario field is used.
- `fake-redis.ts` (95 lines): goes with `lock.ts`.
