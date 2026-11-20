# Repo layout

On 2026-11-20 (PR #24, then #26): `lib/` shared logic; `runner/` what runs on Actions (composite action, entry points, prompts); `web/` the Next.js receiver, standalone (not a workspace, so runners never install Next.js); workflows stay in `.github/workflows/`. Ruben chose `web/app/` over `app/src/app/`.
