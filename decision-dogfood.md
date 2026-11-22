# Decision: the factory builds itself (2026-11-22)

- asf-demo is a target repo too; portfolio stays the demo. The App was already installed there. Labels created on 2026-11-22 (on closed #8, so no runs started).
- Guardrails wanted but deferred: branch protection on main and a narrower agent token (#45). Until then a human's merge is the only gate; fallback is a revert in GitHub's UI or a fix by hand from a Claude Code session. Core changes (router, receiver, run base) stay chief-of-staff builds until the factory has proven itself.
- Canary (#46): `canary.yml` adds `agent:smoke` to asf-demo #44 (hard-coded) with the App's token, so GitHub signs the webhook; checks working comment < 10 s, reply within 3 min, no leftover, no Redis error; no 👀 check; daily 04:47 UTC and by hand. Instead of sharing the webhook secret (which would let anyone forge any sender).
- Retro on asf-demo: no code change; factory retro tickets get `agent` too (prompt line, in #46's PR).
- First factory ticket on asf-demo: #40, once the canary passes.
