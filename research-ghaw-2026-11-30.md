> Researched 2026-11-30 for Ruben (gh-aw, AWF, kudmitry article). Grill Q230–Q235.

# GitHub Agentic Workflows (gh-aw) and the "self-hosted software development factory", compared with our factory

Researched 2026-11-30. Primary sources only:

- gh-aw docs site, https://github.github.com/gh-aw/ (pages cited as `/gh-aw/<path>/` + section).
- gh-aw repo, https://github.com/github/gh-aw, shallow clone of `main` at `dbc7b21` (2026-11-30). The docs site is built from `docs/src/content/docs/` in that repo, so a repo path maps to a site URL (`reference/safe-outputs.md` is https://github.github.com/gh-aw/reference/safe-outputs/).
- Releases page, https://github.com/github/gh-aw/releases.
- Dmitry Kudryavtsev, "Self-Hosted Software Development Factory", 2026-11-29, https://kudmitry.com/articles/self-hosted-software-development-factory/.

The GitHub REST API for `github/gh-aw` was not reachable from this session, so stars, issue counts and commit cadence are not covered. Statements marked **[inference]** are mine, not the sources'.

---

## 1. What gh-aw is

- It is a GitHub CLI extension (`gh extension install github/gh-aw`). You write a workflow as Markdown with YAML frontmatter, and `gh aw compile` turns it into a standard GitHub Actions workflow (`.lock.yml`). Built-in engines are Copilot, Claude Code, Codex, Gemini and Pi. (README, intro and "How Agentic Workflows work".)
- It is meant to sit beside deterministic CI, not replace it: "it does not replace it" (README).
- License is MIT. It is "built and maintained by the GitHub Next team at GitHub" (`/gh-aw/about/`, Project and Team).
- The README warns: "Use it with caution, and at your own risk" (README, "Security and permissions").

### Maturity and versions

- The releases page shows v1.4.2 (30 Nov), v1.4.1 (28 Nov), v1.4.0 (23 Nov), v1.3.x and v1.2.x (early to mid November). All are marked **Pre-release** except **v1.2.2 (10 Nov), which is marked "Latest"** (https://github.com/github/gh-aw/releases).
- The CHANGELOG shows v0.33 in Dec 2025, v0.36 in Jan 2026 and v0.40.1 on 2026-02-03. The project is therefore about a year old and passed 1.0 in 2026.
- Release cadence is "weekly or bi-weekly minor". Each minor is published as a prerelease and floated for a few days. On Monday the last known-good prerelease is promoted to stable. "Version numbers increment on a time cadence, not on the scope of changes" (`/gh-aw/reference/releases/`, Release Cadence).
- Breaking changes come in minor releases. v1.4.0 brought fail-closed safe-output authorization, a new default model routing, removal of the native Jira, Linear and Azure DevOps integrations in favour of connectors, fork PRs off by default, and required checksum pins. v1.4.1 brought work-queue protocol v4 (blog "Weekly Update – November 30, 2026", `docs/src/content/docs/blog/2026-11-30-weekly-update.md`). The CHANGELOG "Unreleased" section has more breaking changes (`issue-intent` is now experimental and off by default).
- Compiled lock files embed the gh-aw version. At runtime, activation checks the version against `.github/aw/compat.json`, which has `blockedVersions`, `minimumVersion` and `minRecommendedVersion`. **Old compiled workflows can be made to fail remotely until you recompile** (`/gh-aw/reference/releases/`, Version Enforcement in Compiled Workflows).
- The landing page links "The technical preview deck". Cloud Hypervisor and NVX are labelled "preview runtimes", and "ARC and GHES end to end remain unconfirmed" (https://github.github.com/gh-aw/, Keep going and Enterprise ready). The MCP gateway, connectors, durable runs, `merge-pull-request` and `gateway-dispatch` triggers are all labelled experimental on their own pages (cited below).

## 2. How compilation works

- The frontmatter (`on`, `permissions`, `tools`, `engine`, `safe-outputs`, `network`, …) is compiled into the lock file. The Markdown body is loaded at runtime (`/gh-aw/introduction/overview/`).
- The compile steps are schema validation, expression safety checks, SHA-pinning of every action, and optional actionlint, zizmor and poutine scans (`/gh-aw/introduction/architecture/`, Compilation-Time Security). Pins are cached in `.github/aw/actions-lock.json` (`/gh-aw/reference/releases/`, How Lock Files Are Pinned).
- Generated jobs: `pre_activation` (role checks, stop-after, skip-if, command matching) → `activation` (sanitizes event text, checks the lock file is fresh) → `agent` (read-only permissions) → `detection` (threat detection) → one safe-output job per type, with scoped write permissions → `conclusion` (`/gh-aw/reference/compilation-process/`, Job Types and Job Dependency Graphs).

## 3. Safe outputs, compared with our factory tools

### How gh-aw does it

- The agent requests writes through a `safeoutputs` MCP server or CLI. Calls are buffered as an artifact (`agent_output.json`). After the agent job **completes**, separate jobs that hold the write permissions validate and apply them: "write operations are deferred to separate jobs that execute only after the agent completes" (`/gh-aw/introduction/architecture/`, Safe Outputs: Permission Isolation).
- Each output type is declared in frontmatter and has a per-run `max` (`/gh-aw/reference/safe-outputs/`, Available Safe Output Types).
- **GitHub types:** create, update and close issue; add-comment; hide-comment; labels; assign; milestone; create-pull-request; push-to-pull-request-branch; update and close PR; PR review comments; `submit-pull-request-review`; reply to and resolve review threads; projects; releases; check runs; code-scanning alerts; dispatch-workflow, call-workflow and dispatch-repository; assign-to-agent (Copilot coding agent); and `merge-pull-request`, which is experimental.
- **System types (always on):** `noop`, `report-missing-tool`, `report-missing-data`, `request-continuation`.
- **Policy knobs relevant to our rules:**
  - `submit-pull-request-review.allowed-events: [COMMENT]` is "infrastructure-level enforcement", and the docs recommend it as the default for review bots. This is the same as our COMMENT-only rule (`/gh-aw/reference/safe-outputs/`, Submit PR Review).
  - `target-repo` and `allowed-repos` handle cross-repo writes. `required-author` restricts PR updates to PRs by a given author (blog, 2026-11-30).
  - Title-based deduplication and "close older issues" exist (`/gh-aw/reference/safe-outputs/`, Title-Based Deduplication and Auto-Close Older Issues).
  - `safe-outputs.authorization` can require an external authority's decision before outputs run, and it fails closed (`/gh-aw/reference/safe-outputs/`, intro).
  - `staged: true` gives a dry run with no API side effects (Staged Mode).
- **Content sanitization:** @mentions are neutralized to `` `@user` ``, "fixes #123" is neutralized, XML tags are converted, non-allowlisted URLs become `(redacted)`, and input is capped at 0.5 MB / 65k lines (`/gh-aw/introduction/architecture/`, Content Sanitization).
- **Secret redaction:** every file under `/tmp/gh-aw` is scanned for the values of `secrets.*` before artifacts are uploaded (Secret Redaction).
- **Threat detection:** a separate AI job reviews the buffered outputs and patch for injection, secret leaks and malicious code. It can be extended with TruffleHog, Semgrep and similar tools. The default is **warn mode** (`continue-on-error: true`), and strict mode blocks (`/gh-aw/introduction/architecture/`, Threat Detection Pipeline; `/gh-aw/reference/threat-detection/`).
- **Custom writes:**
  - `safe-outputs.jobs` are custom jobs exposed to the agent as MCP tools. They receive `$GH_AW_AGENT_OUTPUT` and run after the agent (`/gh-aw/reference/custom-safe-outputs/`).
  - `safe-outputs.scripts` and `safe-outputs.actions` wrap any public Action as a once-callable tool.
  - `mcp-scripts` run **on the runner host, outside the sandbox, with secret access**, and "must only implement READ-ONLY operations" (`/gh-aw/reference/mcp-scripts/`).
- **Mid-run human input:**
  - `safe-outputs.steer: true` creates a run-scoped issue before the agent starts. Users comment with the keyword `steer` while the run is in progress, and the agent is told to read those comments (`/gh-aw/reference/safe-outputs/`, Steering Issues).
  - `request-continuation` with `route: dispatch|workqueue|issue` hands remaining work to a successor run. The `issue` route waits until a user with write access closes an approval issue as completed. A depth budget (`max-depth`) applies (Continuation Requests).

### Comparison with our factory tools

| Aspect | gh-aw safe outputs | Our factory tools (stdio MCP server holding the tokens) |
|---|---|---|
| When a write happens | After the agent job ends, in a separate job | Immediately, during the run |
| Where the token lives | Only in the safe-output jobs. The agent job is read-only, and model keys sit behind the AWF API proxy | Only in the tool-server process (planned). Today, same OS user and no sandbox |
| Rules | Declarative per type: `max`, `allowed-events`, `target-repo`, labels, title prefix, `required-author`, authorization, threat detection, sanitization | In code: plan gate, may_direct, secret scan, duplicate refusal, COMMENT-only, mentions only of participants |
| Conversational loop (reply, then continue) | Not possible inside one run, because writes are deferred. Needs `steer` (reads only), continuation or a new trigger | Native: reply → poll → classifier (continue/redirect/stop) |
| Domain tools (`write_plan`, `hand_off`, `file_ticket`, plan gate) | No equivalent. Would be custom safe-output jobs plus continuation routes | Built in |

**[inference]** The batch-at-end model is the main mismatch with our design. Our in-run `reply` and the poll-and-classify loop only work because our tools act at once. Under gh-aw, each human turn would become a new run (slash command or comment trigger), or would be read through a steer issue that the agent cannot answer until the run ends.

## 4. Sandbox, firewall and network

- **AWF (Agent Workflow Firewall)**, from the separate repo `github/gh-aw-firewall`, is the default and is on unless explicitly disabled (`/gh-aw/reference/sandbox/`, Configuration).
  - It runs the agent in a container on an internal Docker network. iptables sends all HTTP(S) through a Squid proxy that enforces a domain allowlist (`/gh-aw/introduction/architecture/`, Agent Workflow Firewall; `/gh-aw/reference/network/`, Implementation).
  - A "chroot mode" mounts host binaries read-only and leaves `$HOME`, the workspace and `/tmp` writable. The Docker socket is hidden (`/gh-aw/reference/sandbox/`, Filesystem Access and Host Binaries).
  - Turning the sandbox off needs `features.dangerously-disable-sandbox-agent: true` and `strict: false`.
- **Runtimes** (`sandbox.agent.runtime`):
  - `docker` (default, rootless AWF).
  - `docker-sudo-iptables`.
  - `cloud-hypervisor`: a KVM microVM, preview, GitHub-hosted Ubuntu x86_64 only.
  - `nvx`: a fail-closed microVM, preview.
  - The docs warn: "The default Docker runtime runs the agent as the runner's user and shares the runner's `/tmp`, so a sandbox escape can reach runner processes and their tokens". They recommend `nvx` for workflows that untrusted actors can trigger (`/gh-aw/reference/sandbox/`, Runtime Profiles).
- **Network** (`network:`):
  - The default `defaults` allows only certificate, JSON-schema and Ubuntu archive hosts. `network: {}` blocks everything.
  - Ecosystem bundles are available (`node`, `python`, …), plus custom domains, wildcards and a `blocked:` list.
  - The same list also controls URL sanitization (`/gh-aw/reference/network/`).
  - Engine CLIs are installed before the sandbox starts, and model traffic goes through the AWF **API proxy**, which "may hold endpoint-specific credentials" (`/gh-aw/introduction/architecture/`, Layer 1).
- **MCP servers:**
  - Stdio (`command`), `container`, HTTP `url` and registry servers are supported, with `allowed:` tool filtering (`/gh-aw/guides/mcps/`, Custom MCP Server Types and MCP Tool Filtering).
  - The **MCP Gateway** runs each MCP server in its own container. It is experimental (`/gh-aw/reference/sandbox/`, MCP Gateway (Experimental); `/gh-aw/introduction/architecture/`, MCP Gateway and Firewall Integration).
  - **Integrity filtering** (`min-integrity: merged|approved|unapproved|none`) hides GitHub content from low-trust authors. `approved` is automatic on public repos (`/gh-aw/introduction/architecture/`, Integrity Filtering).
- **Threat model text:** the trusted substrate includes the runner host, firewall, API proxy and MCP gateway. Authored custom steps and jobs "are trusted executable code, not automatically confined to the agent sandbox" (`/gh-aw/introduction/architecture/`, Layer 2).

## 5. Triggers, commands, labels and who may trigger

- Every Actions trigger is available (`/gh-aw/reference/triggers/`).
- **`slash_command:`** (`/gh-aw/reference/command-triggers/`):
  - The command must be the first word of the comment or body.
  - It can be limited to issue or PR comment events.
  - It adds an 👀 reaction and a started/completed status comment by default.
  - `strategy: centralized` generates one `agentic_commands.yml` dispatcher plus a `/help` command.
- **`label_command:`** fires when a label is applied and removes the label so it can be applied again (`/gh-aw/reference/triggers/`, Label Command Trigger).
- **`on.roles`** is an exact-match allowlist. The default is `[admin, maintainer, write]`, and failing actors are cancelled. `on.bots` and `skip-roles` also exist (Filtering by Repository Access Roles).
  - **[inference]** This is the trigger-level equivalent of our `may_direct`. It gates who starts a run, not whose later comments the agent obeys during a run.
- **Human gates:**
  - `manual-approval: <environment>` uses Actions environment protection on the activation job (Manual Approval Gates).
  - `request-continuation route: issue` is described above.
  - `lock-for-agent: true` locks the issue during a run (Issue Locking).
  - `stop-after`, `skip-if-match` and `skip-if-no-match` are available (Trigger Filtering).
- **Jira and third-party systems:**
  - Native Jira handlers were **removed in v1.4.0**. Jira is now an **experimental connector**: a Markdown declaration imported from `.github/workflows/connectors/jira.md` that grants exact resources (cloud IDs, issue keys, projects, JQL). It gives read tools over Atlassian MCP or REST and safe outputs `jira-create-issue`, `jira-update-issue`, `jira-add-comment` and `jira-add-label` (`/gh-aw/reference/connectors/`, intro and Jira; `/gh-aw/reference/safe-outputs/`, Jira Safe Outputs).
  - Native Jira **triggers** need `on.gateway-dispatch` plus an approved webhook receiver, which "Compilation deploys no receiver". The docs recommend `workflow_dispatch` in the meantime (`/gh-aw/reference/connectors/`, Connector triggers and the webhook gateway).
  - **[inference]** Our Jira Automation → `workflow_dispatch` approach is therefore still the practical route even under gh-aw.
  - Linear, Azure DevOps, Slack, Teams, Confluence, Sentry, ServiceNow, GitLab and others have connectors, all experimental.

## 6. Reuse, central repo and multi-repo

- **Imports.** `imports:` pulls shared Markdown fragments (tools, MCP servers, prompts, steps, jobs), locally or cross-repo as `owner/repo/path@ref`. Remote fragments are cached by SHA. Parameterized imports use `import-schema` with `uses`/`with` (`/gh-aw/reference/imports/`).
- **`gh aw add owner/repo/wf@vX`** installs a whole workflow with a `source:` field. `gh aw update` 3-way-merges upstream changes (`/gh-aw/guides/sharing-workflows/`).
- **Reusable workflow (our platform mode).** Give the central Markdown `on: workflow_call`, compile it, and commit the `.lock.yml` under the central repo's `.github/workflows/`. Callers write `uses: my-org/agentic-workflows/.github/workflows/review.lock.yml@v1` with `secrets: inherit` (`/gh-aw/reference/faq/`, "Can I reuse an agentic workflow outside .github/workflows/?"). Cross-org callers need `inlined-imports: true` (`/gh-aw/reference/imports/`, Self-Contained Lock Files).
- **CentralRepoOps.** A central automation repo holds the workflows and credentials. An optional orchestrator uses `dispatch-workflow` to start workers, and workers use `checkout.repository` plus cross-repo `target-repo` safe outputs to open PRs in target repos. Nothing is installed in the targets. The pattern is labelled "Advanced" (`/gh-aw/patterns/central-repo-ops/`; `/gh-aw/reference/cross-repository/`).
- **Multi-phase pattern ResearchPlanAssignOps:** research → plan issues → assign to Copilot → review and merge, with "every transition is a human checkpoint" (`/gh-aw/patterns/research-plan-assign-ops/`).

## 7. Cost and limits

- Cost is Actions minutes plus inference. **AI Credits (AIC)** are 1 AIC = $0.01, computed by AWF on a best-effort basis (`/gh-aw/reference/cost-management/`, AI Credits).
- **Default guardrails:** 20 min on the agentic step, 60 min on the agent job, 10 min on detection, 1000 AIC per run and 5000 AIC per workflow per day. `max-turns` defaults to 500 (Prevent Runaway Costs; `/gh-aw/reference/engines/`).
- There are also `max-ai-credits` per run, a daily cap per workflow, the detection budget (400 AIC by default), an admission gate, and `gh aw logs` / `gh aw audit` for cost and run forensics (`/gh-aw/reference/cost-management/`).
- Overhead is about 1.5 min of runner setup per job. A typical run is a 10–30 s pre-activation plus 1–15 min of agent (Cost Components).
- **[inference]** Each run has at least 4–5 jobs, so the fixed minute cost per run is higher than our single-job run.

## 8. Engines

- **Built-in:** Copilot (default; `copilot-requests: write` or `COPILOT_GITHUB_TOKEN`, a PAT), Claude Code (`ANTHROPIC_API_KEY` or WIF), Codex, Gemini (deprecated), Pi, and Agy (experimental). Custom engines can be imported as definitions (`/gh-aw/reference/engines/`, Built-in AI engines; `/gh-aw/introduction/how-they-work/`).
- Features vary by engine (`max-turns`, bash allowlists, native MCP, durable sessions). `engine.durable` is experimental (Engine Feature Comparison; Durable runs).

---

## 9. The article: "Self-Hosted Software Development Factory" (Kudryavtsev, 2026-11-29)

**Goal.** Run Claude Code agents off the laptop on an always-on home lab, with one VM per project, maximum isolation, zero manual setup, everything self-hosted, and no control panel beyond a custom harness.

**Components** (article sections Hardware, Networking, Services, Control Center, Workflow and Harness):

- **Hosts and network:**
  - Proxmox on two mini PCs, with one disposable VM per project.
  - VLANs: `srv` for services and `dev` for the agent VMs, with only small firewall holes between them, so that "a rogue AI agent can't scan the entire network and find management ports".
  - The CI runner sits in its own isolated VLAN.
- **Services:**
  - Technitium for DNS and DHCP.
  - Forgejo for git, issues and Forgejo Actions CI.
  - **Semaphore UI for deploys.** Deploy keys were moved out of Forgejo because an agent could write a workflow that dumps them. Deploys are triggered by webhook after `main` succeeds.
  - `main` is protected, and the human approves every merge.
- **Secrets:** Infisical **agent-vault** is a proxy that holds the API keys. "Dev VMs never hold secrets". Each VM trusts the proxy's CA. A replacement with an mitmproxy wrapper is planned.
- **Provisioning:** cloud-init, Ansible and `chezmoi`, driven by the custom `kamino` CLI. `kamino` clones repos, creates a **bot user** with collaborator access, provisions vault entries and runs Ansible. A nightly self-update job re-applies the configuration.
- **Harness `tipoca`:**
  - A Forgejo webhook listener with rules.
  - An issue labelled `status/ready`, with `stage/research|plan|implement` labels steering the flow, gets a tmux session running Claude in a worktree. The session resumes with `claude --resume` on the issue's stable ID after a reboot.
  - Claude uses the bot credentials directly to comment, open PRs and create issues.
- **Periodic jobs:**
  - "Inspired by GitHub Agentic Workflows", each job is `.agents/jobs/<job>.md` with a cron schedule, run by a systemd timer.
  - Jobs use the **safe-outputs** concept, for example at most one PR and three issues.
  - Jobs run as **a separate Linux user without sudo and without Forgejo access**. "They can only request actions". `tipoca` validates the requests against safe-outputs and performs the Forgejo calls itself.
  - Sentry is polled because the lab is not reachable from the internet.
- **Operations:** a tmux status view, Pushover alerts on every failure, and work from the phone through a Forgejo app.
- **Knowledge:** short learnings go in `AGENTS.md`, longer ones in `docs/`. There is no cross-VM knowledge store yet.

**Lessons and open problems (stated):**

- Secrets in CI are a risk, which is why deploys moved out.
- Poisoned code can still be built and deployed: "The world is far from perfect".
- Agent-vault's vendor is pushing its platform.
- VLANs made DNS and ACLs complex.
- Untrusted-input jobs are riskier, hence the sandbox user.
- Cross-VM knowledge is unsolved.
- RAM is limited.
- The author calls it "99% vibe-coded".
- It has no automated reviewer, no queue and no cost numbers.

**How it compares with ours:**

| | Article | Our factory |
|---|---|---|
| Hosting | Self-hosted home lab, Forgejo | Customer's GitHub Actions, no hosting |
| Trigger | Forgejo webhook, labels, timers, Sentry polling | Actions events, Jira Automation → `workflow_dispatch` |
| Flow | Labels `stage/research→plan→implement`; human merges | Chained tasks plan → implement → review → retro; plan gate in code |
| Agent writes | **Interactive issue sessions use bot credentials directly**; only periodic jobs go through validated requests | All writes through our MCP tool server; rules in code |
| Isolation | VM per project, VLANs, separate no-sudo user for jobs, secrets proxy | No sandbox yet; a separate OS user is planned |
| Secrets | Never on the VM (agent-vault proxy) | Tokens only in the tool-server process (planned) |
| Review | Human only | Agent review (COMMENT-only) plus human |
| Long-lived session | tmux plus `claude --resume` per issue | One run per ticket, polling, 10-min warm window |

---

## 10. What gh-aw could replace or improve, what to borrow, risks

### Could replace or improve (and what we would lose)

1. **The agent sandbox and egress control (AWF).**
   - Gain: container or microVM isolation, a Squid domain allowlist, the Docker socket hidden, model keys behind an API proxy, and firewall logs.
   - Our plan of "own OS user, no sudo, tokens only in the tool server" gets weaker isolation than AWF's network namespace. gh-aw's own docs say that even its default Docker runtime shares `/tmp` and the runner user ("a sandbox escape can reach runner processes and their tokens"), so separating the user is necessary but not sufficient.
   - Lose: our Sandcastle-driven CLI invocation and control over the agent loop.
   - **[inference]** AWF is a separate repo (`github/gh-aw-firewall`). Whether it can be used standalone, outside gh-aw-compiled workflows, was not verified.
2. **Trigger plumbing and who may trigger.** `slash_command`, `label_command`, `on.roles`, reactions and status comments, `lock-for-agent`, `manual-approval`. Lose: nothing major. Our `may_direct` also filters mid-run comments, which `on.roles` does not.
3. **The simple single-shot tasks** (review on PR, retro, triage). These fit safe outputs well. `submit-pull-request-review` with `allowed-events: [COMMENT]` matches our rule exactly.
4. **Platform mode.** `on: workflow_call` on a compiled lock file in a central repo, plus thin callers, is documented and matches our `factory.yml` model.
5. **Cost and observability.** `max-ai-credits`, daily caps, `gh aw logs` and `gh aw audit`, OpenTelemetry.

**What we would lose overall [inference]:**

- The **in-run conversational loop**: immediate `reply`, polling for new input, and the continue/redirect/stop classifier. Safe outputs are applied only after the agent job ends, and `steer` is read-only input.
- **Chaining** plan → implement → review in one run with an in-code plan gate. gh-aw would express this as separate workflows linked by `dispatch-workflow` or `request-continuation` (the `issue` route is an approval gate), each run paying job overhead.
- **Domain tools** (`write_plan`, `hand_off`, `file_ticket`) as first-class tools. Each would become a custom safe-output job.
- **The provider-agnostic core.** gh-aw compiles only to GitHub Actions. No Azure Pipelines target was found in the docs. Its Azure DevOps support is a work-item connector, not a CI target.

### Ideas to borrow (without adopting gh-aw)

- **Declarative per-tool policy in config**: `max` per run, allowed targets and repos, allowed review events, `required-author`, title prefix and labels. This sits alongside our in-code rules.
- **Deferred or staged writes for risky outputs.** Buffer `open_pr` or push and check the patch (secret scan, protected-files, optional AI threat-detection pass) before applying it. Keep `reply` immediate.
- **`staged: true` / dry-run mode** for the whole tool server. This is useful for demos and tests.
- **Sanitization of untrusted input before the prompt**: neutralize @mentions and `fixes #N`, convert tags, redact non-allowlisted URLs, cap size. Apply the same to **outputs**, which strengthens our "mentions only of participants" rule.
- **Secret redaction of all artifacts and logs** by exact-value match of known secrets, run always.
- **Integrity filtering**: hide or flag content from low-trust authors in what the agent reads, not just in who can trigger.
- **An egress allowlist** for the agent process, even without AWF. The article's lesson to keep deploy secrets out of the CI the agent can touch applies here too.
- **Version enforcement** (`compat.json` blocked/minimum versions) for our caller workflows pinned to `factory.yml@vX`.
- **`noop`, `report-missing-tool` and `report-missing-data`** as standard tools, so the agent can say "nothing to do" or "I lack X" in a structured way.
- **Continuation with a depth budget** (`max-depth`) for chained runs.
- From the article: a **secrets proxy** so the agent environment never holds keys; jobs run as a **separate no-sudo user** that "can only request actions"; failure push notifications; knowledge written back to `AGENTS.md` and `docs/`.

### Risks of adopting gh-aw

- **Pre-release churn.** Only v1.2.2 is "Latest". Weekly minors, versioned by time, carry breaking changes (v1.4.0 removed the native Jira integration and changed the default model routing). Remote `compat.json` can fail old lock files until they are recompiled. Many relevant features are experimental: connectors, MCP gateway, durable runs, microVM runtimes, gateway triggers, merge-pull-request.
- **Lock-in to GitHub.** It is GitHub Actions only and tied to `gh` and the `github/gh-aw-actions` pins. That conflicts with the provider-agnostic and Azure Pipelines goal. **[inference]** Adopting it would fork our core into a GitHub path and a non-GitHub path.
- **Copilot-first defaults.** Copilot is the default engine and new default model routing is Copilot-specific. Claude is supported through `ANTHROPIC_API_KEY`.
- **Complexity and authority surface.** The generated lock files and many jobs are not meant to be edited by hand. Custom steps and jobs run outside the sandbox and are trusted code.
- **Experimental status in the source itself:** "Use it with caution, and at your own risk" (README).

---

## AWF standalone

Question: can the Agent Workflow Firewall (`github/gh-aw-firewall`, CLI `awf`) be used without gh-aw to wrap an agent CLI (Copilot CLI, or Claude Code started by a Node process) in a GitHub Actions job?

Sources: shallow clone of `github/gh-aw-firewall` `main` at `c567081` (2026-11-30). Paths below are relative to that repo. Tags come from `git ls-remote`. Nothing was executed. **[inference]** marks my own conclusions. Where a doc and the code disagree, the code is cited.

**Short answer: yes.** AWF is documented and shipped as a standalone CLI with its own setup Action. It wraps any shell command, and its docs show Copilot CLI and Claude Code examples with no gh-aw involved. The main limits for our design: it runs on Linux only and needs Docker; a host-side stdio tool server cannot be reached directly; and the docs only cover GitHub Actions and local Linux use.

### Install and usage
- It is a CLI wrapper: `awf [options] -- <command>`. The `--` separates firewall options from the command (README "Get started fast"; `docs/usage.md` "Command-Line Options").
- In CI the recommended install is the composite Action `uses: github/gh-aw-firewall@<reviewed-commit-SHA>`, with inputs `version` and `pull-images`. It verifies attestations and checksums, then puts `awf` on PATH (`docs/github_actions.md`; `action.yml`). The Action requires a trusted `gh` that supports `attestation verify` (`action.yml`, "Install awf").
- Other install routes: `install.sh` (exact version plus a reviewed checksums digest, optionally `--rootless`, or `gh`-authenticated), or build from source with npm (README; `docs/quickstart.md` options 1–3).
- Runtime: Docker 20.10+ with Compose v2. Every run starts a Squid proxy container, an agent container and an API-proxy sidecar, and images come from `ghcr.io/github/gh-aw-firewall` (README "How it works"; `docs/usage.md` `--image-registry`). `awf predownload` and `--skip-pull` support offline use (`docs/usage.md` "Using Pre-Downloaded Images").
- The docs show standalone agent examples:
  - Copilot: `sudo -E awf --allow-domains github.com,api.github.com,registry.npmjs.org 'npx @github/copilot@latest --prompt "Hello"'` (`docs/github_actions.md` "Complete Example").
  - Claude Code: `export ANTHROPIC_API_KEY=...; sudo awf --allow-domains api.anthropic.com -- claude-code "..."` (`docs/api-proxy-sidecar.md` "Claude Code example").
  - `--tty` is "required for interactive tools like Claude Code" (`docs/usage.md`).

### How a command is wrapped
- A single quoted argument is run by a shell inside the sandbox, so `$VARS` expand there. Multiple arguments are shell-escaped one by one (`docs/usage.md` "Command Passing with Environment Variables").
- **Chroot is always on.** The agent container does `chroot /host`, so host binaries (Node, Python, the tool cache) are used under their normal paths. Capabilities are dropped and the command then runs as the **host user, matched by UID** (`docs/chroot-mode.md` Overview and "Execution Flow" steps 6–9). The host needs `capsh` and a glibc userspace; Alpine/musl hosts are rejected (`docs/chroot-mode.md` "Requirements").
- Networking. The CLI default is now "strict security (network-isolation + api-proxy)": an internal Docker network whose only egress is a dual-homed Squid, with "no sudo/NET_ADMIN". `--legacy-security` brings back the iptables mode, which needs sudo (`src/cli-options.ts` `--network-isolation` and `--legacy-security`; `docs/compatibility.md` "Runner topology").
- Docs disagree on sudo. Most examples still say `sudo awf`, and `docs/user-mode.md` says the CLI "requires sudo" for iptables. **[inference]** That predates strict mode becoming the default. Plan for sudo or Docker-group access anyway, since awf has to drive Docker.
- `--agent-timeout`, `--memory-limit` (default 6g) and `--pids-limit` cap the run (`docs/usage.md`).

### Domain allowlist config
- Flags:
  - `--allow-domains a.com,b.com`. A bare domain also matches its subdomains. Wildcards such as `*.x.com` and `api-*.x.com` work, as do `http://`/`https://` prefixes that restrict the scheme.
  - `--allow-domains-file` takes a file with `#` comments.
  - `--block-domains` and `--block-domains-file` take precedence over allow rules.
  - `--ruleset-file` takes YAML rules.
  - URL path filtering needs `--allow-urls` together with `--ssl-bump`.
  
  Sources: `docs/usage.md` intro, "Command-Line Options" and "Domain Whitelisting".
- A declarative `--config <json|yaml>` file follows a published schema (`docs/awf-config.schema.json`). For example, `network.allowDomains[]` maps to `--allow-domains` (`docs/awf-config-spec.md` §5).
- Limits: no IPv6, no HTTP/3, no internationalized domain names (`docs/usage.md` "Limitations").
- The API-proxy sidecar is "explicitly exempt from Squid's domain allowlist". **[inference]** The LLM endpoint still has to be allowlisted for the agent's own non-proxied calls in some examples.

### Files and the checkout: can the agent write and commit?
- The workspace (`$GITHUB_WORKSPACE` or the current directory) is bind-mounted **read-write** at the same absolute path (`docs/chroot-mode.md` "Read-Write Mounts"; `docs/selective-mounting.md`). `--container-workdir` starts the command there (`docs/usage.md` "Working Directory").
- The agent runs as the host UID, and files it creates keep host ownership (`docs/user-mode.md`; `docs/chroot-mode.md`). **[inference]** It can therefore edit the checkout and run `git commit` locally. Host `/usr` is mounted read-only, so the host `git` binary is available.
- Home directory: the real `$HOME` is **not** mounted. The agent gets an empty writable home plus allowlisted tool directories (`.config`, `.cache`, `.local/*`, `.claude`, `.copilot`, `.npm`, `.nvm`, `.cargo` and others). Known credential files are overlaid with `/dev/null`, including `.claude/.credentials.json`, `.config/gh/hosts.yml` and `.docker/config.json` (`docs/chroot-mode.md`; `src/config/sandbox-mount-policy.json`).
- `~/.gitconfig`, `~/.git-credentials`, `~/.ssh` and `~/.netrc` are in `forbiddenSubdirs` (`src/config/sandbox-mount-policy.json`). **[inference]** Git identity (`user.name`/`user.email`) has to be passed through env or repo-local config.
- The workspace's own `.git/config` is **not** in the credential mask list. Only the enclave feature rewrites a seed's `.git/config` (`src/enclave/staging.ts`). **[inference]** If `actions/checkout` runs with its default `persist-credentials: true`, the `GITHUB_TOKEN` stored as an extraheader in `.git/config` is readable by the agent, and the agent could push with it if `github.com` is allowlisted. Use `persist-credentials: false` and push from a host-side step or from our tool server.
- `filesystem.allowWrite` in the config file can narrow writable binds to listed paths (`docs/awf-config-spec.md` §4.1).
- Other mounts: `-v/--mount host:container[:ro|rw]`. Host paths must already exist (`docs/usage.md`; `docs/environment.md` "`--mount`").

### Reaching our host-side stdio MCP tool server
- Stdio MCP servers "run as child processes" of the agent, so they live **inside** the sandbox. Loopback traffic is exempt from the proxy (`docs/architecture.md` §4 "MCP Server Handling").
- **[inference]** If the agent spawns our tool server over stdio, the server runs inside the sandbox as the agent's UID. Its tokens would then have to enter the sandbox, through `-e` or a mounted file, where the agent can read them. That defeats the purpose.
- The documented route to a host service is HTTP: run the service on the host and pass `--enable-host-access --allow-host-ports <port> --allow-domains host.docker.internal`. Under the default topology mode this is "an HTTP/HTTPS proxy path" through Squid, not a direct route. The listener must bind to the gateway interface, not `127.0.0.1` (`docs/usage.md` "Host Access (MCP Gateways)", "Host-gateway DNS and browser URLs", "Example: MCP Gateway on Host").
- Alternative: run the server as a trusted container and attach it with `--topology-attach <container>` (`docs/usage.md` "Host-run Docker Compose frontends").
- gh-aw itself works this way. Its MCP gateway (mcpg) runs as a host-network container on port 8080. mcpg spawns the stdio children and the agent reaches it over HTTP (`docs/network-isolation-design.md` §2).
- **[inference]** For us this means wrapping the factory tool server in an HTTP/streamable MCP transport, or putting a small stdio↔HTTP bridge inside the sandbox in front of a host HTTP endpoint. Either way the endpoint needs its own authentication, because the docs warn that host access "exposes services reachable on the permitted host ports" (`docs/usage.md` "Security Considerations").
- The Docker socket is masked with `/dev/null` unless `--enable-dind` is passed, which "allows firewall bypass" (`docs/chroot-mode.md` "Hidden Paths"). The `docker run` stdio MCP example in `docs/github_actions.md` "MCP Server Configuration" therefore looks stale under current defaults **[inference]**.

### Do runner env vars and tokens leak in?
- By default only a fixed list is forwarded. The code's `alwaysForwardVars` covers `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN`, `USER`, `XDG_CONFIG_HOME`, `GITHUB_SERVER_URL`/`GITHUB_API_URL`, `ADO_MCP_AUTH_TOKEN`, Docker client vars and a few OTEL vars. Anything in the excluded set is dropped (`src/services/agent-environment/env-passthrough.ts`).
- The API proxy cannot be disabled (`docs/api-proxy-sidecar.md` note). With it on, the GitHub token variables (`GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN`, `COPILOT_GITHUB_TOKEN`, `GITHUB_PAT`, …) and the LLM keys (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_API_KEY`, `OPENAI_API_KEY`, …) are **excluded** from the agent (`src/services/agent-environment/excluded-vars.ts`; `docs/authentication-architecture.md` agent service config).
- Docs that conflict with this code: `docs/environment.md` "Default Behavior" and `docs/awf-config-spec.md` §8.4 still say `GITHUB_TOKEN`/`GH_TOKEN` are forwarded. **[inference]** Those docs are stale.
- LLM keys stay in the sidecar. The agent gets `ANTHROPIC_BASE_URL=http://172.30.0.30:10001` and placeholders, and Claude Code gets an `apiKeyHelper` (`CLAUDE_CODE_API_KEY_HELPER`) (`docs/api-proxy-sidecar.md` "Environment variables", "Agent container").
- Supported sources: static `ANTHROPIC_API_KEY` or Anthropic WIF/OIDC (same doc, note on `ANTHROPIC_AUTH_TOKEN`; `docs/auth-matrix.md`). **[inference]** A Claude subscription OAuth token is not a documented sidecar credential, and `.claude/.credentials.json` is masked.
- Copilot: `COPILOT_GITHUB_TOKEN` is held in the sidecar and Copilot runs in offline+BYOK mode, which "disables native `web_fetch` / `web_search`" (`docs/api-proxy-sidecar.md`, `COPILOT_OFFLINE` row).
- `--env-all` forwards everything except `PATH`, `SUDO_*`, `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RESULTS_URL` and the Actions OIDC request vars. It also writes the values in plaintext to `/tmp/awf-*/docker-compose.yml`. The docs say to use it "only in trusted local development" (`docs/environment.md` "Security Warning: `--env-all`" and line 228).
- Env vars with arbitrary names (for example our tool server's token) are **not** forwarded unless `-e` or `--env-all` is used (`env-passthrough.ts`) **[inference from code]**.
- A one-shot-token `LD_PRELOAD` library and an entrypoint cleanup step clear protected tokens from `/proc/*/environ` after the first read (`docs/token-unsetting-fix.md`; `docs/authentication-architecture.md` "Protected tokens by default").

### Runner user and /tmp
- The command runs as the invoking host user, looked up by UID. `HOME` comes from the host `$HOME`, not a hard-coded `/home/runner`, so self-hosted runners with other service-account homes work. `--home <dir>` sets a job-scoped home (`docs/environment.md` "Self-hosted runner home directory support"). Without chroot the container user is `awfuser`, with its UID adjusted to match the host user (`docs/user-mode.md`).
- **`/tmp` in the sandbox is a private tmpfs, and the host `/tmp` is never exposed.** The only shared path is `/tmp/gh-aw`, read-write, a "narrow host handoff; do not place privileged host IPC here" (`docs/chroot-mode.md` "Read-Write Mounts"; `docs/selective-mounting.md`). `TMPDIR` defaults to the private `/tmp` (`docs/environment.md` "Temporary directory").
- On the host side, AWF writes its work directory (compose file, logs) to `/tmp/awf-*` by default (`docs/environment.md` NFS section; `--work-dir`).
- Chroot mode backs up and temporarily replaces the host `/etc/resolv.conf` (`docs/chroot-mode.md` "DNS Configuration"). **[inference]** That matters on a persistent self-hosted runner.

### License, maturity and versioning
- License: MIT, "Copyright (c) 2025 GitHub Next" (`LICENSE`; README "License").
- The README calls it "a part of GitHub's explorations of Agentic Workflows" (README tip).
- There are about 260 tags, and the newest is `v0.29.22`. The project is still **0.x**. `package.json` reads `0.23.1`, which does not match the tags.
- The README warns that "Releases v0.25.21 through v0.25.39 were retired due to a bug that impacted billing" (README banner).
- The docs advise pinning the Action to a commit SHA and pinning `--image-tag` with digests (`docs/github_actions.md` "Pinning Docker Image Versions").
- Several runtimes are marked preview: Cloud Hypervisor, NVX, gVisor and sbx. Network-isolation is still described as "Experimental" in `docs/usage.md` even though the CLI now makes it the default (`src/cli-options.ts`). **[inference]** The interface and docs change fast, so expect breaking changes between minor versions.

### OS and runner support
- **Linux only.** Ubuntu 22.04+ or a compatible distribution, x86_64 and arm64 (README "Requirements").
- The setup Action accepts **only Linux x64**. It errors on other OSes and on arm64 (`action.yml`, "Validate runner OS and architecture").
- macOS and Windows runners are "❌ Not Supported". macOS runners cannot run Docker (no nested virtualization), and Windows lacks Linux containers (`docs/compatibility.md` "GitHub Actions Runners").
- CI covers `ubuntu-latest`, `ubuntu-24.04` and `ubuntu-22.04`. `ubuntu-24.04-arm` is a capability only, with no live CI (`docs/compatibility.md`).
- **Self-hosted Linux runners** that share a filesystem with the Docker daemon are supported if they meet the same prerequisites, but "hosted-runner checks do not certify arbitrary self-hosted images… Validate the actual runner" (`docs/compatibility.md` "Runner topology").
- ARC/DinD needs a privileged DinD sidecar plus `--docker-host-path-prefix`. Kubernetes mode without a Docker daemon is unsupported (`docs/compatibility.md`; `docs/arc-dind.md`; `docs/network-isolation-design.md` header).

### Outside GitHub Actions (for example Azure Pipelines agents)
- The docs never mention Azure Pipelines, GitLab or Jenkins (grep over `README.md` and `docs/*.md`).
- The CLI is documented for plain local Linux use. The quickstart's "Option 1: Install Script (Recommended for Local Use)" runs `awf --allow-domains github.com 'curl …'` (`docs/quickstart.md`).
- Some behaviour is explicitly specified for runs outside Actions:
  - If `GITHUB_PATH` is unset ("outside GitHub Actions or on self-hosted runners"), AWF falls back to `process.env.PATH` (`docs/environment.md` line 392).
  - "Outside GitHub Actions the sidecar mints one UUID per process" (`docs/auth-matrix.md` line 203).
- `ADO_MCP_AUTH_TOKEN` is always forwarded, and `.azure` is a mounted tool directory with its token caches masked (`env-passthrough.ts`; `sandbox-mount-policy.json` comment).
- **[inference]** It should work on a Linux Azure Pipelines agent with Docker, using `install.sh` with a pinned version and checksum (the setup Action is Actions-only). This is unsupported territory, with no CI evidence.
- **[inference]** GitHub-specific conveniences will be missing outside Actions: `GITHUB_WORKSPACE` and `GITHUB_PATH` defaults, OIDC auth via `ACTIONS_ID_TOKEN_REQUEST_*`, and `awf logs summary` written to `$GITHUB_STEP_SUMMARY`. Pass `--container-workdir` explicitly.
