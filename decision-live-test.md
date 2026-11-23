# Decision: live test with a test account (2026-11-23)

Grilled with Ruben; ticket asf-demo#61.

- The App's own comments and labels aren't input, so a scripted live test needs a person: machine account `asf-tester`, Triage on asf-demo, token `ASF_TESTER_TOKEN`.
- `lib/live-test.ts` + `live-test.yml` on asf-demo; one throwaway ticket labelled `live-test`, chained scenarios (conversation → waiting input → thread → retro); cleanup in finally incl. retro tickets linking its PR.
- Checks structure, not content; timing limits; red run on failure; job summary with the conversation's shape.
- Runs weekly (Mon 05:13 UTC) and by hand, case by case: after merges that change prompts, routing, run base, receiver or labels; ask Ruben when unsure (≈10 agent runs per pass).
- Glossary: **Live test** (weekly and by hand). Canary stays daily.
- Ruben: create the account, add the secret, set asf-demo Watch to "Participating and @mentions".
