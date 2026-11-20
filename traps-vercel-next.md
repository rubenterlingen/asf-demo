# Vercel and Next.js traps

Learned on 2026-11-20:
- Turbopack resolves nothing outside its root: set `turbopack.root` to the repo root to import `../lib`. `.ts`-extension imports then work (Next 16.4.6, tested).
- Next.js routes must live in a folder named `app` (top level or `src/`).
- Vercel Hobby is personal/non-commercial only.
- `vercel.json` can't set Root Directory, environment secrets or the project link.
- GitHub needs a webhook response within 10 s.
- Copilot CLI gets its prompt on argv; Sandcastle caps it at 120 KiB.
- A Vercel env var change needs a redeploy.
