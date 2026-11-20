# Copilot as the agent

On 2026-11-20 (asf-demo#27, PR #28): repository variable `ASF_AGENT` picks `claude` (default) or `copilot`; `ASF_COPILOT_MODEL` names the model (`auto` when empty); secret `COPILOT_GITHUB_TOKEN` is a fine-grained token on Ruben's account with Copilot Requests (personal repos can't use `GITHUB_TOKEN` for Copilot). Sandcastle already had `copilot()`.

On 2026-11-20 Ruben set `ASF_AGENT=copilot` and `ASF_COPILOT_MODEL=claude-opus-5.5`; Smoke run 44819081198 passed.
