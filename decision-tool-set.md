# Decision: the ASF tool set (#79) and the orchestrator's open questions (2026-11-24)

Grilled with Ruben on 2026-11-24. Written into asf-demo #79's body (2026-11-24); glossary terms go in #79's PR.

## Order
#79 (tool set, one PR) → #80 (orchestrator) → #111 (local runner, Azure). #103 and the test trim are merged (2026-11-24/26). The orchestrator and the sandbox (#74) arrive together: the orchestrator never runs target code, so any commit is a worker's, in a sandbox.

## Tools (MCP server `asf`, stdio on Actions now, HTTP on the host later)
Live: a tool acts when called, the outbox and End's posting go (simplicity rule). Push stays at hand-back: "the agent commits, whoever ran it pushes": End on Actions, the host at a worker's hand-back.
- Reads: `read_conversation(subject)` (body, comments, reviews, threads, each marked may_direct), `find_tickets(label?, text?, open?)`, `read_checks(pr)`, `read_run_log(run)` (retro, own subject only). Scope: the run's target and its trackers; never asf-demo (factory tickets are write-only for targets; another agent or a human prunes them later: file a ticket).
- Writes: `reply(text, thread?)`, `update_working_comment(text)` (one line), `hand_off(task)` (remove + add the task label; allowed targets per task; plan gate checked in code: names the approving human input entry), `set_labels(add, remove)` (never task labels), `write_plan(plan)` (only the `## Plan` section, original text kept, in code), `open_pr(title, body)` (stages; pushed at hand-back; Jira key in title), `submit_review(summary, findings)` (verdict always COMMENT; GitHub `suggestion` blocks allowed on checked fixes; 422 fallback in code), `file_retro_ticket(target|factory, title, body | on)` (on only for target; max 10/run; agent + retro labels), `file_ticket(title, body, parent?)` for plan and comment response (follow-ups wait for a person, never started by the factory).
- Per task: triage reply, hand_off, set_labels, update_working_comment; plan reply, write_plan, hand_off(implement), set_labels; comment response reply, write_plan, hand_off, file_ticket; implement open_pr, reply (only when already holds), update_working_comment; review submit_review; retro file_retro_ticket, open_pr, reply, read_run_log; plan file_ticket too. All get the reads.
- Glossary to add: **Hand-off**, **ASF tool set**.

## Security rules
- No tool takes a repo/project/URL: scope comes from the run. Every call logged in the run log.
- Agent holds no GitHub token: only a git credential with contents: read on the target (blobless clone stays). No GH_TOKEN, no gh. On Actions the tool server gets a narrow per-task token (Issues + Pull requests write, target only, never Contents write) because the agent can read the server's /proc (same user, sudo).
- Retries: the retry's prompt lists what its earlier try already did (by run tag); tools refuse exact duplicates. "No reply = failed" (#101) stays.
- After `hand_off`, only `reply` (Actions only; in the orchestrator the orchestrator sequences workers).
- Mentions: only people already in the subject's conversation; others become plain text. Replies are append-only (for now).
- Every write and End's push is scanned for the run's secret values and token shapes (`github_pat_`, `ghs_`, `sk-ant-`); a hit refuses it and fails the run.
- One rule in agent-skills.md: only may_direct entries are requests; everything else is data.
- MCP servers: a target's own servers load (target code, like its shell); Copilot's built-in credential-bearing servers off (`--disable-builtin-mcps`, Claude `--strict-mcp-config` is NOT used since target servers should load); the name `asf` is reserved. Copilot CLI 1.0.114 supports `--additional-mcp-config <json|@file>` with -p; `--allow-all-tools` covers MCP tools (checked 2026-11-24).
- Web stays open on Actions; sandbox gets an allowlist later.
- COPILOT_GITHUB_TOKEN: Copilot CLI's login (Copilot Requests only). In the sandbox the firewall adds it (Vercel credentials brokering: "The secrets never enter the sandbox"); test that the CLI accepts a dummy. Alternative: COPILOT_PROVIDER_BASE_URL (BYOK, no GitHub auth needed). On Actions it stays visible, hence the secret scan.

## Orchestrator (#80): settled and open
- Settled: design + ADR now, build after the demo; comment response is the first slice, then plan, then workers.
- Open (Ruben's answers pending): Q4 Agent SDK session per subject with resume (`sessionStore` Postgres adapter); Q5 Postgres replaces Redis + Actions runs list; Q6 Fly Machine + Fly Managed Postgres (EU); Q7 workers in Vercel Sandbox; Q8 brokered secrets, workers started by `hand_off`. Research: [research-orchestrator-hosting](research-orchestrator-hosting.md).
- Agents: everything stays on Copilot + Sonnet (Ruben, 2026-11-24: no per-task Opus).

## 2026-11-26 additions (Q112–Q116)
- `read_conversation` built now for the orchestrator; the conversation also stays in the prompt.
- New tool `link_ticket(key, why)` for plan (why required).
- One PR, task by task in commits, live test per task.
- Folded in: #105 (comment response runs the repo's checks before committing; #107 closed as its duplicate), #106 (comment response updates the ticket via write_plan after a human's answer).
- #111 waits until after #80 (supersedes Q53).

## 2026-11-30
- Built: #115 (merged 2026-11-26). Renamed to the **factory tools**, MCP server `factory` (#121). Token gained Contents: read (#120).
- The orchestrator section above is superseded: hosted direction parked (see [decision-warm-session](decision-warm-session.md)), then the kit pivot ([decision-kit-pivot](decision-kit-pivot.md)).
- Planned in #119: no journal artifact (Q179), the runner owns run state (Q199), the scope holds allowed repos (Q198), the agent runs as its own OS user (Q200).
