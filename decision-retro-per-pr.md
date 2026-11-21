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
