# Copilot as the agent

On 2026-11-20 (asf-demo#27, PR #28): repository variable `ASF_AGENT` picks `claude` (default) or `copilot`; `ASF_COPILOT_MODEL` names the model (`auto` when empty); secret `COPILOT_GITHUB_TOKEN` is a fine-grained token on Ruben's account with Copilot Requests (personal repos can't use `GITHUB_TOKEN` for Copilot). Sandcastle already had `copilot()`.

On 2026-11-20 Ruben set `ASF_AGENT=copilot` and `ASF_COPILOT_MODEL=claude-opus-5.5`; Smoke run 44819081198 passed.

On 2026-11-21 Ruben switched `ASF_COPILOT_MODEL` to `claude-sonnet-5.5` (cheaper than Opus); Smoke run 44879835795 passed in 61 s. Supersedes the Opus line above.

On 2026-12-02 (#159) `ASF_COPILOT_MODEL` was replaced by `FACTORY_MODEL_HIGH` (plan, plan beside, retro) and `FACTORY_MODEL_MEDIUM` (implement, review). Supersedes the model lines above.

On 2026-12-05 (#175, 3eae63a) the default agent became `claude` again, with per-agent model ids: `claude-opus-5-5`/`claude-sonnet-5-5` on Claude Code, the dotted ids on Copilot; `factory.yml` passes the model variables. Copilot stays available with `FACTORY_AGENT=copilot`. Supersedes "Copilot as the agent" as the default; whether asf-demo's own `ASF_AGENT`/`FACTORY_AGENT` variable still says `copilot` is unchecked (the proxy can't read Actions variables).
