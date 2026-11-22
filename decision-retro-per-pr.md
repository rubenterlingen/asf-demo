# Decision: retro per closed PR, and no demos in ASF (2026-11-21)

Grilled with Ruben on 2026-11-21; the plan is in asf-demo#7's body.

- **No demos or recordings in ASF** (asf-demo#8 closed as not planned). ASF stays repo agnostic: the `pr` skill's Evidence section asks for screenshots when the environment allows, and the target repo owns that environment. Retros propose improvements. First test: `agent:retro` on a visual portfolio PR; #10 should raise quiet evidence gaps too.
- **No custom evidence check** in the retro prompt; add one only if a real retro misses the gap.
- **Every closed PR** in the target repo can get a retro, human PRs included ("instant usefulness on any repo"), except `agent/retro-*` PRs. Runs only on a signal (PR, factory-run or ticket signals, or `agent:retro`), checked in `lib/` before any agent starts.
- **Never silent:** working comment and reply on every retro'd PR, invited or not.
- **Inputs** collected by `lib/` into one folder: PR, closing tickets with plan, Sandcastle logs found through reply tags (30-day artifacts).
- **Output:** one retro PR in the target repo (`agent`, `agent:review`, body = Review's spec); ASF proposals (prompts, asf-demo `.agents/skills`) as `retro` issues in asf-demo, no target code or log text, duplicates get a link comment. A target repo knows nothing about asf-demo, so ASF findings never go in its PR.
- **ASF's skills are asf-demo's own** (`lib/workspace.ts` copies `.agents/skills`); agent-skills plays no part in runs. Ruben wants it kept that way.
- **#10 ranks:** link comments on `retro` issues show how often a problem comes up.
- Glossary: **Retro PR**, **Retro issue**; Retro's last sentence tightened.

## Round 2 (2026-11-22), after the two-axis review
- Reply: "I opened #N with N proposals." or "Nothing to improve from this PR."; never mentions the factory (target users needn't know). Retro tickets name the PR as a URL in backticks: no cross-reference on the target PR.
- **Retro ticket**, not Retro issue (glossary avoids "issue").
- Text and review signals only from OWNER/MEMBER/COLLABORATOR/CONTRIBUTOR or factory directors (covers POs); others counted, not quoted (prompt injection).
- Dropped signal: plan edited after the PR opened (a human editing a plan is steering).
- Findings = changes requested or inline comments ("LGTM" isn't one); "Update branch" merges aren't a push after review.
- **`needs-human` means stuck:** only the chain guard adds it, human input/push removes it; prompts stop adding it on questions and removing it in handoffs. Pause comment on PRs: "Reply or push to continue."
- **Implement has no readiness check** (Ruben: `agent` triage decides; `agent:implement` alone is quick prototyping, good for demos). `planned` = information only.

## Round 3 (2026-11-22): retro tickets in the target (#42, PR #43)
- Every target proposal → a retro ticket with `agent` + `retro` (label created with `--force` if missing); one retro PR closes the tickets the retro could make itself; workflow changes go in their ticket.
- `agent` added by the App starts no triage (route `human: true`): a retro ticket waits for a person's comment or task label. Ruben wanted `agent` so comments are picked up.
- Reply: "I filed #a, #b and #c, and opened #N for #a and #b." Glossary: Retro ticket covers both places.
- Upstash: kept our fetch client (Node-only rule for end step and receiver); added the SDK's retry defaults (5 × e^n·50 ms) in 802b034.
