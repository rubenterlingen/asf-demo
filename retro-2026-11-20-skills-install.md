# Retro: skills install subagent (2026-11-20)

Source: the subagent that opened asf-demo PR #31.

- `HOME=$(pwd) npx skills …` (AGENTS.md's command) leaves an untracked `.npm/`. Fixed on 2026-11-20: `.gitignore` gets `.npm/` (PR #31).
- `chief-of-staff` comes from upstream `skills/in-progress/`: unstable, may change shape; its lock entry has no `pluginName`.
- `npx skills add -l` showed a wrong description for `chief-of-staff`; the installed SKILL.md was right. Read installed files, not the listing.
