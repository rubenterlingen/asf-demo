# The agent gets a narrow token, and the run's end pushes

Every target repo, its files, its code and its people may be hostile, so the agent may be steered against us. The factory's secrets, its code and asf-demo must stay safe even then, and the harm stays within the target repo, through the agent's narrow token. So the agent's git gets a token that only reads the target repo, and the agent writes everything else through the factory tools (ADR 0002), whose server holds a token without Contents: write: the agent commits, and the run's end, with the App's full token, pushes the run's own branch alone and opens its PR. Begin and End keep the full token.

## Considered Options

- **Branch protection**, so the agent's token could push its branch but not the default branch: not available on private repos on the free plan.
- **The agent pushes with Contents: write**: without branch protection, that token pushes any branch, the default branch too.

## Consequences

- Known gap until the sandbox (#74): the agent runs unsandboxed on the runner, so it can change the factory's checkout, and what End runs, before End runs. Until then only Ruben's own repos are connected.
- A target's `factory:setup` script (#100) is target code too: Begin runs it on the runner before the agent of a task that may change code, unsandboxed until #74, so like the agent it can change the runner and what End runs. It gets the job's environment without the factory's secrets (`lib/setup.ts`), never the App's key or token, Jira's token or Redis's credentials; git, through the home folder's config, carries the agent's narrow token, as for the agent.
- The agent follows a target's own agent files, whichever tool they're written for: they're how the people on that repo want the work done. A hostile one is contained by the narrow token and the sandbox (#74), not by skipping its files (#76, not planned).
- On Copilot CLI the agent runs with `--allow-all-paths` (`lib/agent.ts`), as without it Copilot is denied every file outside the checkout, the retro's inputs and its skills too. So until the sandbox (#74) the agent may read the whole runner.
- What a task may do is its row of tools in `lib/tasks.ts`; a task the table doesn't know gets none.
- The App can't push files under `.github/workflows/`, so the prompts keep workflow changes out of the commits.

## Update (2026-12-01)

`factory:setup` runs as the agent user (`FACTORY_AGENT_USER`), through sudo and without sudo rights of its own, never as the runner. Plan works in the checkout first, so the setup script in its `package.json` may be the agent's own: run as the runner, it would read the runner's environment and tokens. With the agent user it gets that user's home and none of the runner's environment (`lib/setup.ts`).
