// The agent's kind and effort, apart from lib/agent.ts: the web receiver uses these types, and
// lib/agent.ts imports Sandcastle, which only the runner installs.

/** The CLI a task runs on: Claude Code, or GitHub Copilot CLI. */
export type AgentName = "claude" | "copilot";

/** How hard the agent thinks: a level both CLIs take. */
export type Effort = "low" | "medium" | "high";
