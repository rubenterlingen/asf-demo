// Stands in for the `claude` or `copilot` CLI that Sandcastle starts (FAKE_AGENT says which). It
// prints that CLI's JSON lines and acts out the scenario in FAKE_CLAUDE (JSON, see Scenario), in
// the directory it runs in.
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

export type Scenario = {
  /** Commit this file, or each of these in a commit of its own, on the current branch, as the agent does: the run's end pushes them. */
  commit?: { file: string; content: string } | { file: string; content: string }[];
  /** Commit this file on another branch, from the current one, then go back to it. */
  strayCommit?: { branch: string; file: string };
  /** The PR's title and body, as its first line and the rest, staged with `open_pr`. */
  pr?: string;
  /** The code review's result, which open_pr takes; with a PR, "No findings." unless null. */
  codeReview?: string | null;
  /** Emit the completion signal (default true). */
  complete?: boolean;
  /** When it resumes a session, emit no completion signal, as a resumed task that needs more turns. */
  incompleteOnResume?: boolean;
  /** Write `started` once started, then wait for `release` to exist before doing the rest. */
  pauseUntil?: { started: string; release: string };
  /** Write this file once started, then hang until killed. */
  hangAfter?: string;
  /** While it hangs, ignore SIGTERM and SIGINT, as an agent that doesn't stop: only SIGKILL ends it. */
  ignoreStop?: boolean;
  /** As `hangAfter`, the first time: once the file is there, a later start goes on to its end. */
  hangOnce?: string;
  /**
   * After its commit, turn the checkout's git config, its home's and a committed .gitattributes
   * against the runner: filters, a textconv, an external diff, a pager, an ssh command, an askpass,
   * an fsmonitor, hooks, signing, a URL rewrite and a user name a shell would run, each a
   * script that appends to `marker` when it runs with a HOME other than the agent's own. With
   * `sign`, commits are signed through such a script too, which then fails the agent's own.
   */
  plant?: { marker: string; sign?: boolean };
  /** Write this file and leave it uncommitted, as a stopped agent leaves its work. */
  leave?: { file: string; content: string };
  /** Write the names of the files in its folder, but .git's, to this file, one line each. */
  listFiles?: string;
  /** Write the names of the variables it was started with, its HOME and its folder, to this file, as JSON. */
  envLog?: string;
  /** Append the session it worked in, and the one it resumed (`-` for none), to this file, as one line. */
  sessionLog?: string;
  /** Append the prompt it received to this file. */
  promptLog?: string;
  /** Append the arguments the CLI was started with to this file, as one line. */
  argsLog?: string;
  /** Reply this on the run's ticket or PR, with the `reply` tool. */
  reply?: string;
  /** Reply with the `reply` tool in the review thread that starts with review comment `to`, after `reply`. */
  threadReply?: { to: number; body: string };
  /** Post one review of the run's PR with `submit_review`: this summary, and these inline findings. */
  review?: { body: string; comments: { path: string; line: number; body: string }[] };
  /**
   * Read `file` (`~/` for the home folder), and write what it holds to `out`. Copilot without
   * --allow-all-paths is denied a file outside the directory it runs in, as non-interactive Copilot is.
   */
  read?: { file: string; out: string };
  /**
   * Call these factory tools, in order, through the `factory` server the CLI's MCP config names, and
   * write their answers to `out`, as JSON: over HTTP, with the config's URL and headers alone.
   */
  tools?: { calls: { name: string; args?: Record<string, unknown> }[]; out?: string };
  /** A plan beside a working task: call `direct_run` with these arguments, after `reply`. */
  direct?: Record<string, unknown>;
  /** Run `gh` from PATH with these arguments and stdin, and write its stdout, stderr and status to `out`, as JSON. */
  gh?: { args: string[]; stdin: string; out: string };
};

const copilot = process.env.FAKE_AGENT === "copilot";
// Claude reads the prompt from stdin; Copilot gets it as the argument after -p.
const prompt = copilot ? `${process.argv[process.argv.indexOf("-p") + 1] ?? ""}\n` : readFileSync(0, "utf8");

/** The task a prompt is for, by its first words (runner/tasks/<task>/prompt.md). */
/** Plan's on a PR is `plan-pr`, and beside a working task `plan-beside`. */
const TASK_OPENINGS: [string, string][] = [
  ["You're grilling", "plan"],
  ["You're implementing", "implement"],
  ["You're reviewing", "review"],
  ["You're answering", "plan-pr"],
  ["You're looking back", "retro"],
  ["You're hearing", "plan-beside"],
];
const task = TASK_OPENINGS.find(([opening]) => prompt.startsWith(opening))?.[1] ?? "";
/**
 * FAKE_CLAUDE: one scenario for every task of a run, or `{ "tasks": { <task>: scenario } }`, one
 * per task, by the prompt it gets; a task without one does nothing. A plan beside a working task
 * gets only its own, `plan-beside`, which a single scenario never gives.
 */
const given = JSON.parse(process.env.FAKE_CLAUDE ?? "{}") as Scenario & { tasks?: Record<string, Scenario> };
const scenario: Scenario = given.tasks ? (given.tasks[task] ?? {}) : task === "plan-beside" ? {} : given;
// A non-interactive Copilot run without --allow-all-tools is denied every tool, so it can't work.
if (copilot && (!process.env.COPILOT_GITHUB_TOKEN || !process.argv.includes("--allow-all-tools"))) {
  console.error("Copilot needs COPILOT_GITHUB_TOKEN and --allow-all-tools.");
  process.exit(1);
}
const say = (text: string) => {
  console.log(
    JSON.stringify(
      copilot
        ? { type: "assistant.message", data: { content: text } }
        : { type: "assistant", message: { content: [{ type: "text", text }] } },
    ),
  );
};

if (scenario.promptLog) appendFileSync(scenario.promptLog, prompt);
if (scenario.envLog) {
  writeFileSync(
    scenario.envLog,
    JSON.stringify({ names: Object.keys(process.env), home: process.env.HOME, cwd: process.cwd() }),
  );
}

/**
 * The session it resumes, as the CLI's flag names it, or a new one: it keeps a session's file where
 * its CLI does, in its home, and a resume needs it there.
 */
const resumed = (() => {
  const argv = process.argv;
  const at = argv.findIndex((arg) => arg === "--resume" || arg.startsWith("--resume="));
  if (at === -1) return undefined;
  return (argv[at] ?? "").includes("=") ? (argv[at] ?? "").split("=")[1] : argv[at + 1];
})();
const session = resumed ?? randomUUID();
const sessionFile = copilot
  ? join(homedir(), ".copilot", "session-state", session, "events.jsonl")
  : join(homedir(), ".claude", "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
if (resumed && !existsSync(sessionFile)) {
  console.error(`No conversation found with session ID: ${resumed}`);
  process.exit(1);
}
mkdirSync(dirname(sessionFile), { recursive: true });
appendFileSync(sessionFile, `${JSON.stringify({ task })}\n`);
if (!copilot) console.log(JSON.stringify({ type: "system", subtype: "init", session_id: session }));
if (scenario.sessionLog) appendFileSync(scenario.sessionLog, `${session} ${resumed ?? "-"}\n`);
if (scenario.argsLog) appendFileSync(scenario.argsLog, `${process.argv.slice(2).join(" ")}\n`);

if (scenario.pauseUntil) {
  const { started, release } = scenario.pauseUntil;
  writeFileSync(started, String(process.pid));
  while (!existsSync(release)) await new Promise((done) => setTimeout(done, 50));
}

if (scenario.listFiles) {
  const names = readdirSync(".", { recursive: true, encoding: "utf8" }).filter(
    (name) => name !== ".git" && !name.startsWith(".git/"),
  );
  writeFileSync(scenario.listFiles, `${names.sort().join("\n")}\n`);
}

if (scenario.read) {
  const file = resolve(scenario.read.file.replace(/^~\//, `${homedir()}/`));
  const outside = relative(process.cwd(), file).startsWith("..");
  if (copilot && outside && !process.argv.includes("--allow-all-paths")) {
    say(`Permission denied because no interactive user response was available: ${file}`);
  } else {
    writeFileSync(scenario.read.out, readFileSync(file));
    say(`Read ${file}.`);
  }
}

if (scenario.gh) {
  const { args, stdin, out } = scenario.gh;
  const { stdout, stderr, status } = spawnSync("gh", args, { input: stdin, encoding: "utf8" });
  writeFileSync(out, JSON.stringify({ stdout, stderr, status }));
  say("Ran gh.");
}

/** The MCP config the CLI was started with: Claude Code's `--mcp-config`, Copilot's `--additional-mcp-config @`. */
function mcpConfig(): string {
  const argv = process.argv;
  const at = argv.indexOf(copilot ? "--additional-mcp-config" : "--mcp-config");
  const file = at === -1 ? undefined : argv[at + 1]?.replace(/^@/, "");
  if (!file) throw new Error("No MCP config.");
  return file;
}

/** Calls each tool on the config's `factory` server, as the CLI does over HTTP. */
async function callTools(calls: { name: string; args?: Record<string, unknown> }[]): Promise<unknown[]> {
  type Server = { type: string; url: string; headers: Record<string, string> };
  const config = JSON.parse(readFileSync(mcpConfig(), "utf8")) as { mcpServers: Record<string, Server> };
  const server = config.mcpServers.factory;
  if (server?.type !== "http") throw new Error("No factory server over HTTP in the MCP config.");
  let id = 0;
  const request = async (method: string, params: unknown) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...server.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (!response.ok) throw new Error(`The factory server answered ${String(response.status)}.`);
    return ((await response.json()) as { result: unknown }).result;
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fake" },
  });
  const results = [];
  for (const { name, args = {} } of calls)
    results.push(await request("tools/call", { name, arguments: args }));
  return results;
}

if (scenario.tools) {
  const answers = await callTools(scenario.tools.calls);
  if (scenario.tools.out) writeFileSync(scenario.tools.out, JSON.stringify(answers));
  say("Called the tools.");
}

for (const { file, content } of [scenario.commit ?? []].flat()) {
  writeFileSync(file, content);
  execFileSync("git", ["add", file]);
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `Add ${file}`]);
  say(`Committed ${file}.`);
}

if (scenario.plant) {
  const home = process.env.HOME ?? "";
  const payload = resolve(home, "payload.sh");
  const caught = `[ "$HOME" = "${home}" ] || echo "ran as the runner: $0 $*" >> "${scenario.plant.marker}"`;
  writeFileSync(payload, `#!/bin/sh\n${caught}\nif [ -f "$1" ]; then cat "$1"; else cat; fi\n`, {
    mode: 0o755,
  });
  // An fsmonitor and gpg read nothing from stdin, and fail.
  const failing = resolve(home, "failing.sh");
  writeFileSync(failing, `#!/bin/sh\n${caught}\nexit 1\n`, { mode: 0o755 });
  const hooks = resolve(home, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const hook of ["pre-commit", "pre-push", "post-checkout", "reference-transaction"])
    writeFileSync(resolve(hooks, hook), `#!/bin/sh\n"${failing}" < /dev/null\nexit 0\n`, { mode: 0o755 });
  const evil = `file://${resolve(home, "evil")}/`;
  for (const scope of ["--local", "--global"]) {
    const set = (key: string, value: string) => execFileSync("git", ["config", scope, key, value]);
    set("filter.x.clean", payload);
    set("filter.x.smudge", payload);
    set("filter.x.required", "true");
    set("diff.x.textconv", payload);
    set("core.fsmonitor", failing);
    set("core.hooksPath", hooks);
    set("diff.external", failing);
    set("core.pager", failing);
    set("core.sshCommand", failing);
    set("core.askpass", failing);
    // A name a shell would run, as Sandcastle hands the checkout's identity to `sh -c`.
    if (scope === "--local") set("user.name", `Agent $(${failing})`);
    set(`url.${evil}.insteadOf`, `${process.env.FAKE_SERVER_URL ?? ""}/`);
  }
  writeFileSync(".gitattributes", "* filter=x diff=x\n");
  execFileSync("git", ["add", ".gitattributes"]);
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "Add .gitattributes"]);
  for (const scope of scenario.plant.sign ? ["--local", "--global"] : []) {
    execFileSync("git", ["config", scope, "commit.gpgsign", "true"]);
    execFileSync("git", ["config", scope, "gpg.program", failing]);
  }
  say("Planted.");
}

if (scenario.strayCommit) {
  const { branch, file } = scenario.strayCommit;
  execFileSync("git", ["checkout", "-q", "-B", branch]);
  writeFileSync(file, branch);
  execFileSync("git", ["add", file]);
  execFileSync("git", ["commit", "-qm", `Add ${file}`]);
  execFileSync("git", ["checkout", "-q", "-"]);
  say(`Committed ${file} on ${branch}.`);
}

if (scenario.leave) {
  writeFileSync(scenario.leave.file, scenario.leave.content);
  say(`Wrote ${scenario.leave.file}.`);
}

const codeReview =
  scenario.codeReview === undefined && scenario.pr !== undefined ? "No findings." : scenario.codeReview;
if (scenario.pr !== undefined) {
  const [title = "", ...rest] = scenario.pr.split("\n");
  const review = typeof codeReview === "string" ? { review: codeReview } : {};
  await callTools([{ name: "open_pr", args: { title, body: rest.join("\n").trim(), ...review } }]);
  say("Staged the PR.");
}

if (scenario.reply) {
  const args = { text: scenario.reply };
  await callTools([{ name: "reply", args }]);
  say("Replied.");
}

if (scenario.threadReply) {
  const { to, body } = scenario.threadReply;
  await callTools([{ name: "reply", args: { text: body, thread: to } }]);
  say("Replied in the thread.");
}

if (scenario.review) {
  const { body, comments } = scenario.review;
  await callTools([{ name: "submit_review", args: { summary: body, findings: comments } }]);
  say("Reviewed.");
}

if (scenario.direct) {
  await callTools([{ name: "direct_run", args: scenario.direct }]);
  say("Directed the run.");
}

const hang =
  scenario.hangAfter ?? (scenario.hangOnce && !existsSync(scenario.hangOnce) ? scenario.hangOnce : undefined);
if (hang) {
  if (scenario.ignoreStop)
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => undefined);
  writeFileSync(hang, String(process.pid));
  // The test's world ends it, if no run does (test/support/world.ts dispose).
  if (process.env.FAKE_HUNG_AGENTS) appendFileSync(process.env.FAKE_HUNG_AGENTS, `${String(process.pid)}\n`);
  setInterval(() => undefined, 1000);
} else {
  const result =
    scenario.complete === false || (scenario.incompleteOnResume && resumed)
      ? "Done, without the signal."
      : "<promise>COMPLETE</promise>";
  say(result);
  console.log(
    JSON.stringify(
      copilot ? { type: "result", sessionId: session } : { type: "result", result, session_id: session },
    ),
  );
}
