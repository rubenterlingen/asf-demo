# Webhook receiver

As of `asf-demo@d307ed4` (PR #26, #16), live since 2026-11-20 ~21:06 UTC at `https://asf-demo.vercel.app/api/github` (Vercel Hobby, Root Directory `web`).

- `web/` is a standalone Next.js 16.4.6 app; its route calls `lib/receiver.ts`.
- Checks `X-Hub-Signature-256` on the raw body, runs the router's `rejection()`, puts 👀 via `acknowledge()`, then sends the same `repository_dispatch` the forwarder sent.
- The App subscribes to Issues, Issue comment, Pull request, Pull request review, Pull request review comment.
- Portfolio's forwarder (`asf.yml`) was removed on 2026-11-20. 👀 now arrives in seconds; the router run starts ~10 s after a comment.
- `web/vercel.json` (PR #28): Next.js, `npm ci`, `maxDuration` 10 s.

## As of `asf-demo@fbd0196` (2026-11-23), supersedes the above
- No 👀 and no `repository_dispatch`: the receiver routes in process (#41) and starts task workflows with `workflow_dispatch` (API 2026-03-10, returns `workflow_run_id`). `maxDuration` is 300 s on Fluid compute. Redis env: `KV_REST_API_URL`/`KV_REST_API_TOKEN`.

## 2026-11-30
Planned to go: #119 (Q189) archives the receiver. GitHub events start the team repo's caller workflow; Jira uses an Automation rule calling `workflow_dispatch`. Still live until #119 ships.
