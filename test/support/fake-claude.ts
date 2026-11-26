// Stands in for the `claude` or `copilot` CLI that Sandcastle starts (FAKE_AGENT says which). It
// prints that CLI's JSON lines and acts out the scenario in FAKE_CLAUDE (JSON, see Scenario), in
// the directory it runs in.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { postsOutbox } from "../../lib/tasks.ts";

export type Scenario = {
  /** Commit this file on the current branch, as the agent does: the run's end pushes it. */
  commit?: { file: string; content: string };
  /** Commit this file on another branch, from the current one, then go back to it. */
  strayCommit?: { branch: string; file: string };
  /** Write this as `.asf/pr.md`, the PR's title and body. */
  pr?: string;
  /** Write this as `.asf/review.md`, the code review's result; with a PR, "No findings." unless null. */
  codeReview?: string | null;
  /** Emit the completion signal (default true). */
  complete?: boolean;
  /** Write this file once started, then hang until killed. */
  hangAfter?: string;
  /** Append the prompt it received to this file. */
  promptLog?: string;
  /** Append the arguments the CLI was started with to this file, as one line. */
  argsLog?: string;
  /**
   * Reply this, on the run's ticket or PR: with the `reply` tool for a task that writes through the
   * asf tools, else in the outbox, with the reply tag its prompt gives.
   */
  reply?: string;
  /** Write a reply to the outbox for the review thread that starts with review comment `to`, after `reply`, with the prompt's reply tag. */
  threadReply?: { to: number; body: string };
  /** End the reply with the prompt's hand-off tag instead of its reply tag. */
  handoff?: boolean;
  /** Post one review with event COMMENT on the run's PR: this body, with the reply tag, and these inline findings. */
  review?: { body: string; comments: { path: string; line: number; body: string }[] };
  /** Write to the outbox that these labels come off the run's ticket or PR. */
  unlabels?: string[];
  /** Write to the outbox that these labels go on the run's ticket or PR, after `unlabels`. */
  labels?: string[];
  /** Write this to the outbox as the ticket's new body. */
  body?: string;
  /** Write these files in the outbox, by their path in `.asf/`, after everything else; `{{REPLY_TAG}}` becomes the prompt's reply tag. */
  outbox?: Record<string, string>;
  /**
   * Read `file` (`~/` for the home folder), and write what it holds to `out`. Copilot without
   * --allow-all-paths is denied a file outside the directory it runs in, as non-interactive Copilot is.
   */
  read?: { file: string; out: string };
  /**
   * Call these ASF tools, in order, through the `asf` server the CLI's MCP config names, and write
   * their answers to `out`, as JSON: the server starts as the CLI starts it, with the config's own
   * environment alone.
   */
  tools?: { calls: { name: string; args?: Record<string, unknown> }[]; out?: string };
  /** Run `gh` from PATH with these arguments and stdin, and write its stdout, stderr and status to `out`, as JSON. */
  gh?: { args: string[]; stdin: string; out: string };
};

const scenario = JSON.parse(process.env.FAKE_CLAUDE ?? "{}") as Scenario;
const copilot = process.env.FAKE_AGENT === "copilot";
// Claude reads the prompt from stdin; Copilot gets it as the argument after -p.
const prompt = copilot ? `${process.argv[process.argv.indexOf("-p") + 1] ?? ""}\n` : readFileSync(0, "utf8");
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
if (scenario.argsLog) appendFileSync(scenario.argsLog, `${process.argv.slice(2).join(" ")}\n`);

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

/** Starts the config's `asf` server and calls each tool, as the CLI does over stdio. */
async function callTools(calls: { name: string; args?: Record<string, unknown> }[]): Promise<unknown[]> {
  type Server = { command: string; args: string[]; env: Record<string, string> };
  const config = JSON.parse(readFileSync(mcpConfig(), "utf8")) as { mcpServers: Record<string, Server> };
  const server = config.mcpServers.asf;
  if (!server) throw new Error("No asf server in the MCP config.");
  const child = spawn(server.command, server.args, {
    env: { ...server.env, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params: unknown) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    const line = (await answers.next()).value as string;
    return (JSON.parse(line) as { result: unknown }).result;
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fake" },
  });
  const results = [];
  for (const { name, args = {} } of calls)
    results.push(await request("tools/call", { name, arguments: args }));
  child.stdin.end();
  return results;
}

if (scenario.tools) {
  const answers = await callTools(scenario.tools.calls);
  if (scenario.tools.out) writeFileSync(scenario.tools.out, JSON.stringify(answers));
  say("Called the tools.");
}

if (scenario.commit) {
  writeFileSync(scenario.commit.file, scenario.commit.content);
  execFileSync("git", ["add", scenario.commit.file]);
  execFileSync("git", ["commit", "-qm", `Add ${scenario.commit.file}`]);
  say(`Committed ${scenario.commit.file}.`);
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

if (scenario.pr !== undefined) {
  mkdirSync(".asf", { recursive: true });
  writeFileSync(".asf/pr.md", scenario.pr);
  say("Wrote the PR.");
}
const codeReview =
  scenario.codeReview === undefined && scenario.pr !== undefined ? "No findings." : scenario.codeReview;
if (typeof codeReview === "string") {
  mkdirSync(".asf", { recursive: true });
  writeFileSync(".asf/review.md", codeReview);
}

/** Writes `content` to `path` in the outbox, `.asf/`. */
function toOutbox(path: string, content: string): void {
  mkdirSync(dirname(`.asf/${path}`), { recursive: true });
  writeFileSync(`.asf/${path}`, content);
}

/** Posts to the run's PR, with the run's GH_TOKEN: a review is the agent's own write. */
async function post(path: string, body: unknown): Promise<void> {
  const { GITHUB_API_URL, GH_TOKEN, ASF_REPO, ASF_NUMBER } = process.env;
  const url = `${GITHUB_API_URL ?? ""}/repos/${ASF_REPO ?? ""}/pulls/${ASF_NUMBER ?? ""}/${path}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${GH_TOKEN ?? ""}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`POST ${path} failed: ${String(response.status)}`);
}

/** The prompt's first reply tag; with `handoff`, marked as triage's HANDOFF_TAG marks it. */
const tag = (handoff = false) => {
  const reply = /<!-- asf-reply [^>]+ -->/.exec(prompt)?.[0];
  return handoff ? reply?.replace(/^(<!-- asf-reply \S+ \S+)(?: [a-z-]+(?= |$))?/, "$1 handoff") : reply;
};

// A task whose prompt writes through the asf tools replies with `reply`; the others, in the outbox.
if (scenario.reply && !postsOutbox(process.env.ASF_TASK ?? "")) {
  const args = { text: scenario.reply, ...(scenario.handoff ? { leaves_input: true } : {}) };
  await callTools([{ name: "reply", args }]);
  say("Replied.");
} else if (scenario.reply) {
  toOutbox("replies/1.md", [scenario.reply, tag(scenario.handoff)].filter(Boolean).join("\n\n"));
  say("Wrote the reply.");
}

if (scenario.threadReply) {
  const { to, body } = scenario.threadReply;
  toOutbox(`replies/2-thread-${String(to)}.md`, [body, tag()].filter(Boolean).join("\n\n"));
  say("Wrote the reply in the thread.");
}

if (scenario.review) {
  await post("reviews", {
    event: "COMMENT",
    body: [scenario.review.body, tag()].filter(Boolean).join("\n\n"),
    comments: scenario.review.comments.map((comment) => ({ ...comment, side: "RIGHT" })),
  });
  say("Reviewed.");
}

const labelLines = [
  ...(scenario.unlabels ?? []).map((label) => `remove ${label}`),
  ...(scenario.labels ?? []).map((label) => `add ${label}`),
];
if (labelLines.length) {
  toOutbox("labels", `${labelLines.join("\n")}\n`);
  say("Wrote the labels.");
}

if (scenario.body !== undefined) toOutbox("body.md", scenario.body);

for (const [path, content] of Object.entries(scenario.outbox ?? {})) {
  toOutbox(path, content.replaceAll("{{REPLY_TAG}}", tag() ?? ""));
}

if (scenario.hangAfter) {
  writeFileSync(scenario.hangAfter, String(process.pid));
  setInterval(() => undefined, 1000);
} else {
  const result = scenario.complete === false ? "Done, without the signal." : "<promise>COMPLETE</promise>";
  say(result);
  if (!copilot) console.log(JSON.stringify({ type: "result", result }));
}
