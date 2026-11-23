# The agent gets a narrow token, and the run's end pushes

Every target repo, its files, its code and its people may be hostile, so the agent may be steered against us. ASF's secrets, ASF's code and asf-demo must stay safe even then, and the harm stays within the target repo, through the agent's narrow token. So the agent's `gh` and git get a token minted per task with only that task's permissions, without Contents: write: it commits, and the run's end, with the App's full token, pushes the run's own branch alone and opens its PR. Begin and End keep the full token.

## Considered Options

- **Branch protection**, so the agent's token could push its branch but not the default branch: not available on private repos on the free plan.
- **The agent pushes with Contents: write**: without branch protection, that token pushes any branch, the default branch too.

## Consequences

- Known gap until the sandbox (#74): the agent runs unsandboxed on the runner, so it can change ASF's checkout, and what End runs, before End runs. Until then only Ruben's own repos are connected.
- The agent follows a target's own agent files, whichever tool they're written for: they're how the people on that repo want the work done. A hostile one is contained by the narrow token and the sandbox (#74), not by skipping its files (#76, not planned).
- On Copilot CLI the agent runs with `--allow-all-paths` (`lib/agent.ts`), as without it Copilot is denied every file outside the checkout, the retro's inputs and its skills too. So until the sandbox (#74) the agent may read the whole runner.
- A task's agent token is a row in `lib/tasks.ts`; a task the table doesn't know gets only Metadata: read.
- The App can't push files under `.github/workflows/`, so the prompts keep workflow changes out of the commits.
