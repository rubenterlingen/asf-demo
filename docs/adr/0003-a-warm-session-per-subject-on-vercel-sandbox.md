# A warm session per subject, on Vercel Sandbox

A reply took 35–63 s on Actions, against the 10–20 s #80 aims for, so a task moves to the sandbox route (#80): each subject gets a named, persistent Vercel Sandbox, and a Copilot CLI session in it whose ID comes from the subject, which every run on the subject resumes. The router lists the run in Redis, the function starts `copilot -p` as a detached command, and the agent reaches the ticket tracker only through the asf function, MCP over HTTP in the receiver's Vercel project. Every input gives the sandbox 15 more minutes; an idle one stops, and its filesystem, with the checkout and Copilot's session files, comes back on the next input. Smoke is the first task on it; each later task's slice deletes its Actions route.

## Considered Options

- **Keep Actions, cache harder**: every run starts a fresh runner, and no cache keeps a session warm between comments.
- **A host of our own (Fly)**: always warm, but one more platform to run, patch and pay for idle (Q140).
- **ACP (`copilot --acp`) instead of a command per prompt**: comes only if the measured start per prompt is slow (Q141).
- **The function awaits the command**: Hobby's functions run 300 s at most, the router's routing included, so a long run would outlive it. The run's wrapper in the VM posts its end instead.

## Consequences

- **The pass** is the run's scope: the router signs it with `ASF_PASS_KEY`, naming the run's target, subject, task, run tag and tools, valid 45 minutes, a Hobby session's longest. The asf function and the end refuse a call unless its signature holds, it hasn't expired, and its run is listed at work and hasn't ended: a run's end revokes its pass at once. On Vercel the sandbox's firewall adds the pass to every request to the function's host, so it never enters the VM, and neither do the git host's read-only token or Copilot's: the VM's Copilot holds a dummy the firewall swaps for the token on Copilot's hosts alone.
- The agent can call the run's end itself, with its own pass: it ends its own run early, and nothing else. It can also send the dummy to Copilot's hosts outside Copilot CLI, which reaches what Copilot's token reaches: a token with Copilot Requests alone.
- The egress allowlist is the function's host, Copilot's API hosts (`api.github.com` and the `api.*.githubcopilot.com` of each plan, from GitHub's Copilot allowlist reference), `github.com` and npm's registry. Copilot's telemetry hosts are left out, with its telemetry off.
- A run on the sandbox route has no Actions run: its ID is its start in ms, so it sorts after every Actions run, and its run log, journal and end mark live in Upstash Redis, keyed by run, as the function keeps nothing between calls. The router counts it at work from its subject's list in Redis, beside Actions' runs; a run whose sandbox stopped before its end has its entry expire with its pass, and the next event clears what it left.
- Actions queues a run behind its group's, and the sandbox route has no queue: a run there that takes nothing over starts only when its group has no run at work, and the event is ignored otherwise.
- The sandbox is the agent's own VM, so ADR 0001's gap (the agent can change what End runs) closes for a task on the sandbox route. At hand-back, implement's slice reads a git bundle from the VM and pushes it from the function.
