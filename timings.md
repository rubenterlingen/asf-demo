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
