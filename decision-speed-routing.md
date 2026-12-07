# Decision: route in the receiver (2026-11-22)

Grilled with Ruben on 2026-11-22; plan in asf-demo#39, measuring the agent in #40.

- Plumbing before the agent was ~33 s of a 63 s reply (two Actions jobs in a row). Self-hosting saves only queue + setup (~10–15 s), and the agent runs with `noSandbox()`, so it only makes sense with ephemeral containers: revisit in #33.
- Targets: working comment < 10 s, plumbing < 15 s.
- Receiver and end step call the router in process; `dispatch.yml` deleted. Per-subject lock: Upstash Redis (Vercel Marketplace), `SET NX` 30 s expiry, wait up to 60 s in `after()`, then log and drop. Vercel Fluid: 300 s max on Hobby; `after()` runs within maxDuration.
- Routing decisions: Vercel logs only (Ruben). My daily check can't see older than ~1 h.
- Receiver posts the working comment; one per subject, handed to the next run on interruption (ids passed as workflow input); no flicker.
- 👀 dropped everywhere; waiting input becomes a line in the working comment.
- Interruption logic unchanged, under the lock.
- Also 2026-11-22: `ready-for-human` gets its own label (PR #38, a12ccd4); `needs-human` only the chain guard's.

## 2026-11-30
Superseded by [decision-kit-pivot](decision-kit-pivot.md) once #119 ships: no receiver, no Redis.

2026-12-06: #182 (merged, closes #176) puts `agent:working` and a 👀 on the run's input right after routing, before the checkout. Supersedes "no 👀" above for the input that starts a run.
