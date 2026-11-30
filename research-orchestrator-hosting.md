# Research: orchestrator host and worker sandboxes (2026-11-24)

For asf-demo #80, #74. List prices, checked 2026-11-24 by an Opus research agent.

- Host: Fly Machine shared-cpu-1x 1 GB $6.70/mo (fra/ams), Fly Managed Postgres from $4/mo; Railway usage-based (HTTP max 15 min); Render paid only (free sleeps); Hetzner CPX02 €6.49 (all ops yours); Cloudflare Containers built to sleep; AWS App Runner closed to new customers since 2026-04-30.
- Sandboxes (50 runs/day × 5 min ≈ 125 h/mo): Vercel Sandbox (Firecracker, deny-all or domain/CIDR egress, credentials brokering: secrets never enter the VM, 45 min Hobby / 24 h Pro, ~$14/mo within Pro credit); E2B (Firecracker, domain allow/deny, header injection beta, ~$21/mo); Daytona (containers, ~$21/mo); Modal (gVisor, secrets as env vars inside); Fly Machines (no domain allowlist); Cloudflare Sandbox SDK (secrets in the Worker, max duration undocumented).
- Agent SDK: sessions are JSONL under ~/.claude/projects; `sessionStore` adapter (S3, Redis, Postgres reference adapters), keyed on cwd; `streamInput()` keeps a session open; sub-agents in `agents` share the parent's process and filesystem, so workers in sandboxes need a hand-off tool that runs `claude -p`/Agent SDK inside the sandbox (`spawnClaudeCodeProcess`); API key via an `ANTHROPIC_BASE_URL` proxy outside the sandbox; Copilot CLI runs as a command inside.
- Ranked: 1. Fly host + Fly Postgres, Vercel Sandbox workers; 2. Fly/Railway host, E2B; 3. all Cloudflare.

Sources: vercel.com/docs/sandbox (pricing, concepts/firewall), e2b.dev/pricing, docs.e2b.dev, daytona.io/pricing, modal.com/pricing, developers.cloudflare.com/sandbox, docs.fly.io/about/pricing, railway.com/pricing, render.com/docs/free, hetzner.com/cloud, docs.aws.amazon.com/apprunner (availability change), code.claude.com/docs/en/agent-sdk (sessions, session-storage, hosting, typescript).

## 2026-11-30
Context only: the hosted orchestrator is parked (see [decision-kit-pivot](decision-kit-pivot.md)).
