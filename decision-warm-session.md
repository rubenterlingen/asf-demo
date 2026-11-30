# Decision: a warm session per subject, all on Vercel (2026-11-26)

Grilled with Ruben, Q135–Q144. Written into asf-demo #80's body (2026-11-26). It replaces #80's earlier direction and its open Q4–Q8 (Agent SDK sessions, Postgres, Fly, workers in a sandbox, brokered secrets).

- Rejected: a resumed Copilot session per event on Actions (Q135–Q138: no). Ruben wants a lot faster, with no Actions overhead, alive while the ticket is in use (15 min per interaction).
- Q140: everything on Vercel. The receiver also routes (Redis lock stays). A named, persistent Vercel Sandbox per active subject; `extendTimeout` 15 min per input; idle → stop → automatic filesystem snapshot → the next input resumes. A per-repo snapshot after asf:setup for new subjects. No orchestrator/worker split for now.
- Q141: no ACP. `copilot -p … --session-id <subject uuid>`, detached `runCommand`; interrupting input kills it. ACP only if the spike shows a slow CLI start.
- Q142: asf tools become a Vercel Function (HTTP MCP); GitHub/Jira tokens stay there. Sandbox egress allowlist: asf function, Copilot API (token brokered), registries, github.com for the read-only clone.
- Q143: the agent commits; the function reads a git bundle, scans it, pushes to agent/<n> only.
- Q144: spike first: measure create, first prompt, warm prompt, resume; dummy-token check for Copilot CLI.

Grounding: Copilot CLI 1.0.114 `--help` (`--session-id`, `-p`, `--acp`, COPILOT_HOME); GitHub Docs (chronicle, session persistence); Vercel Sandbox skill (persistent named sandboxes, extendTimeout, Hobby 45 min / Pro 24 h sessions, Hobby 10 concurrent, snapshots expire 30 days after last use, credential brokering via transform).

Estimates until the spike: warm ~10–20 s per comment; resume adds the VM boot.

## 2026-11-27: Azure (Q145–Q149), for BBTG, not for a customer
Vercel first; sandbox seam (getOrCreate, run, extend, stop, readBundle) so ACA dynamic sessions can be a second adapter; model provider per target (Copilot default, BYOK to Foundry). Risks: Claude in Foundry has no EU data zone yet (Global/US only, EU "Coming 2026"); ACA dynamic sessions in preview, pool-level egress on/off only, no filesystem kept found. Filed as a sub-issue of #80.

## 2026-11-27: build now (Q150–Q156, yes)
No spike (reverted on the branch, 8645f1e). Slice 1 = smoke on the sandbox route. OIDC in the function, so no Vercel token; Ruben adds COPILOT_GITHUB_TOKEN to the receiver's Vercel env once slice 1 is done. The pass: router-signed per run, a capability not a secret (Vercel: firewall header; Azure: session env). asf = one plain HTTP handler (Vercel Function now, Azure Function/Container App later). Journal and run log → Upstash Redis. No git tools: fetch via brokered read-only credential; push only at hand-back from the function; a `push` tool later when a task needs CI mid-run. Orchestrator later: start_worker / hand_back with narrower passes. All in #80's body.

## 2026-11-30
Parked (Q160, 2026-11-27). #117 closed unmerged; the work is on branch archive/sandbox-route (8b37843). #80 and #116 are titled [Parked].
