// The sandbox route: a task that runs in its subject's warm session, a Copilot CLI session in a
// named, persistent sandbox per subject (lib/sandbox.ts), with no Actions run. The router lists the
// run and hands it its working comment under the subject's lock; the launch then begins the run,
// signs its pass, and starts the agent as a detached command, beside a wrapper that tells the asf
// function's end (/api/asf/end) how the agent ended. The agent's tools are the asf function's
// (/api/asf/mcp), reached with the pass the sandbox's firewall adds. Why:
// docs/adr/0003-a-warm-session-per-subject-on-vercel-sandbox.md.
import { createHash } from "node:crypto";
import type { Effort } from "./agent-kind.ts";
import { begin, end, runName, runTag, type Result, type Run } from "./base.ts";
import { issueRef, type Permissions } from "./github.ts";
import { command, type Redis } from "./lock.ts";
import { signPass, type Pass } from "./pass.ts";
import { SANDBOX_PROMPTS } from "./prompts.ts";
import { renderChanges } from "./input.ts";
import { underLock, type RouterContext, type SandboxRoute, type SandboxStart } from "./router.ts";
import {
  addSandboxRun,
  dropSandboxRun,
  readRunRecord,
  sandboxRunsOn,
  updateRunRecord,
  type RunRecord,
} from "./sandbox-runs.ts";
import type { Egress, Sandboxes } from "./sandbox.ts";
import { masked } from "./secrets.ts";
import { describeSubject, repoPath, subjectName, type SubjectRef, type TargetRepo } from "./subject.ts";
import { handsOff, replyMark, runBranch, sandboxMinutes, TASKS, toolsOf } from "./tasks.ts";
import { prNamingText } from "./trackers.ts";
import { earlierWrites, journalArtifact } from "./tools/journal.ts";
import type { ToolScope } from "./tools/scope.ts";
import { readRunLog, redisStore, type RunStore } from "./tools/store.ts";
import { peopleIn } from "./tools/tools.ts";

/** The Copilot CLI the sandbox runs: the one runner/agents/copilot pins, as a test checks. */
export const COPILOT_VERSION = "1.0.114";

/**
 * The token the VM's Copilot CLI holds: no credential, only a mark the firewall replaces with the
 * real one on Copilot's own hosts. Copilot CLI reads it from COPILOT_GITHUB_TOKEN.
 */
export const COPILOT_DUMMY = "github_pat_asf_brokered_by_the_sandbox_firewall";

/**
 * The hosts Copilot CLI calls with its token, as GitHub's Copilot allowlist reference names them:
 * the user and token API, and the Copilot API of each plan. Its telemetry hosts are left out, and
 * the CLI runs with its own telemetry off.
 */
export const COPILOT_HOSTS = [
  "api.github.com",
  "api.githubcopilot.com",
  "api.individual.githubcopilot.com",
  "api.business.githubcopilot.com",
  "api.enterprise.githubcopilot.com",
];

/** How long a sandbox stays up after each input: a new session's timeout, or what a running one gains. */
export const IDLE_MS = 15 * 60_000;

/**
 * How long a run's pass lasts: the longest a run may take, a Hobby sandbox session's 45 minutes.
 * Its run's end revokes it before then.
 */
export const PASS_MS = 45 * 60_000;

/** Where the run's files are in the VM. */
const DIR = "/vercel/sandbox/.asf";
const CHECKOUT = "/vercel/sandbox/target";

export type SandboxConfig = {
  sandboxes: Sandboxes;
  /** The key the router signs each run's pass with, and the asf function checks it with. */
  passKey: string;
  /** The asf function's host, as the VM reaches it. */
  host: string;
  /** Copilot CLI's token, which only the firewall holds. */
  copilotToken: string;
  /** The Copilot model; `auto` lets Copilot pick. */
  model: string;
  effort: Effort;
};

export type SandboxDeps = SandboxConfig & {
  redis: Redis;
  /** Where the git host's API and web pages are. */
  apiUrl: string;
  serverUrl: string;
  /** A fresh installation token for `repo` with only `permissions`. */
  mint: (repo: TargetRepo, permissions: Permissions) => Promise<string>;
};

/** The sandbox a subject's warm session lives in. */
export const sandboxName = (subject: SubjectRef): string =>
  `asf-${repoPath(subject.repo)}-${subject.key}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");

/** The subject's Copilot session, by a UUID its name gives, so every run on it resumes the same one. */
export function sessionId(subject: SubjectRef): string {
  const hex = createHash("sha256").update(describeSubject(subject)).digest("hex");
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A run's Run, as base.ts's begin and end take it. */
const runOf = (record: RunRecord): Run => ({
  task: record.task,
  subject: record.subject,
  interruptible: TASKS[record.task].interruptible,
  runId: record.id,
  attempt: 1,
  try: record.try,
  workingComment: record.workingComment,
});

/** The run's store: its log by its name, and its journal by its chain, which its retries share. */
export const storeOf = (redis: Redis, record: RunRecord): RunStore =>
  redisStore(
    redis,
    runName(runOf(record)),
    `asf-journal-${journalArtifact(describeSubject(record.subject), record.task, record.workingComment)}`,
  );

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The run's prompt: its task's, with what earlier tries did before it. */
function promptOf(record: RunRecord, earlier: string | undefined): string {
  const template = SANDBOX_PROMPTS[record.task];
  if (template === undefined) throw new Error(`${record.task} has no prompt on the sandbox route.`);
  const { state, subject } = record;
  const args: Record<string, string> = {
    REPO: repoPath(subject.repo),
    NUMBER: subject.key,
    SUBJECT: subjectName(subject.key),
    KIND: state?.kind ?? "ticket",
    CHANGES: renderChanges(state?.changes ?? []),
    ...(state?.kind === "ticket" ? { PR_NAMING: prNamingText(subject) } : {}),
    ...(state?.conversation === undefined ? {} : { CONVERSATION: state.conversation }),
  };
  const prompt = template.replace(PLACEHOLDER, (all, key: string) => args[key] ?? all);
  return earlier ? `${earlier}\n\n${prompt}` : prompt;
}

/**
 * The wrapper the agent runs in: it starts Copilot CLI with the run's arguments, stops it at the
 * run's time limit or when its command is killed, and posts how it ended to the asf function's
 * end, which the firewall signs with the run's pass. The VM holds no secret, so neither does this.
 */
const WRAPPER = `// The run's wrapper in its sandbox (lib/sandbox-route.ts): runs the agent, then ends the run.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
const run = JSON.parse(readFileSync("${DIR}/run.json", "utf8"));
const args = ["-p", readFileSync("${DIR}/prompt.md", "utf8"), ...run.args];
const child = spawn("copilot", args, { cwd: run.cwd, env: { ...process.env, ...run.env }, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
const keep = (chunk) => { output = (output + chunk).slice(-8000); };
child.stdout.on("data", keep);
child.stderr.on("data", keep);
let result;
const stop = (why) => { result ??= why; child.kill("SIGTERM"); };
process.on("SIGTERM", () => stop("cancelled"));
const timer = setTimeout(() => stop("timeout"), run.minutes * 60000);
const code = await new Promise((done) => { child.on("close", done); child.on("error", () => done(127)); });
clearTimeout(timer);
result ??= code === 0 ? "success" : "failed";
const body = JSON.stringify({ run: run.run, result, exitCode: code, output });
for (let i = 1; i <= 5; i++) {
  try {
    const response = await fetch(run.end, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (response.status < 500) break;
  } catch {}
  await new Promise((done) => setTimeout(done, 2000 * i));
}
`;

/** Copilot CLI's arguments after its prompt: the run's session, its tools as the only MCP server, no prompts. */
const copilotArgs = (subject: SubjectRef, config: SandboxConfig): string[] => [
  "--session-id",
  sessionId(subject),
  "--allow-all-tools",
  "--allow-all-paths",
  "--no-ask-user",
  "--additional-mcp-config",
  `@${DIR}/mcp.json`,
  "--disable-builtin-mcps",
  "--no-auto-update",
  "--disable-client-telemetry",
  "--model",
  config.model,
  "--reasoning-effort",
  config.effort,
];

/** What the sandbox does once, as it is created: Copilot CLI, and the target checked out. */
const setupOf = (subject: SubjectRef, serverUrl: string): string[] => [
  `copilot --version 2>/dev/null | grep -qF ${COPILOT_VERSION} || sudo npm install -g --no-audit --no-fund @github/copilot@${COPILOT_VERSION}`,
  `git clone -q --filter=blob:none ${serverUrl}/${repoPath(subject.repo)}.git ${CHECKOUT}`,
];

/**
 * The run's egress: the asf function with its pass, Copilot's hosts with its token in place of the
 * VM's dummy, the git host with a token that only reads the target, and npm's registry.
 */
function egressOf(config: SandboxConfig, pass: string, gitToken: string, serverUrl: string): Egress[] {
  const copilot = { authorization: `Bearer ${config.copilotToken}` };
  const git = { authorization: `Basic ${Buffer.from(`x-access-token:${gitToken}`).toString("base64")}` };
  return [
    { host: config.host, headers: { authorization: `Bearer ${pass}` } },
    ...COPILOT_HOSTS.map((host) => ({ host, headers: copilot, onlyWith: COPILOT_DUMMY })),
    { host: new URL(serverUrl).host, headers: git },
    { host: "registry.npmjs.org" },
  ];
}

/** The sandbox route, as the router starts runs on it. */
export function sandboxRoute(deps: SandboxDeps): SandboxRoute {
  return {
    async start(start, router) {
      const run = await addSandboxRun(deps.redis, start.subject, {
        task: start.task,
        try: start.try,
        workingComment: start.workingComment,
        startedAt: new Date().toISOString(),
        expires: Date.now() + PASS_MS,
      });
      return { id: run.id, launch: () => launch(deps, router, start, { ...run, subject: start.subject }) };
    },
  };
}

/** Begins the run and starts its agent; a launch that fails ends the run as failed. */
async function launch(deps: SandboxDeps, router: RouterContext, start: SandboxStart, listed: RunRecord) {
  const store = storeOf(deps.redis, listed);
  const log = (line: string) => store.log(line).catch(() => undefined);
  const since = Date.parse(listed.startedAt);
  const run = runOf(listed);
  await log(`${run.task} on ${describeSubject(run.subject)}, try ${String(run.try)}: routed`);
  try {
    const tracker = router.trackers.of(run.subject);
    const view = await tracker.read(run.subject);
    const branch = runBranch({
      task: run.task,
      subject: run.subject,
      kind: view.kind,
      headRef: view.headRef,
    });
    const state = await begin(run, tracker, view, router.asf, branch);
    const earlier = run.try > 1 ? earlierWrites(await store.journal()) : undefined;
    const name = runName(run);
    const scope: ToolScope = {
      task: run.task,
      run: name,
      subject: run.subject,
      apiUrl: deps.apiUrl,
      serverUrl: deps.serverUrl,
      replyTag: runTag(run, state, replyMark(run.task)),
      ...(handsOff(run.task) ? { handoffTag: runTag(run, state, "handoff") } : {}),
      ...(state.workingCommentId === undefined
        ? {}
        : {
            workingComment: {
              id: state.workingCommentId,
              ...(state.workingCommentThread === undefined ? {} : { thread: state.workingCommentThread }),
            },
          }),
      branch,
      ...(view.kind === "pr" ? { head: (await router.target.pull(issueRef(run.subject))).headOid } : {}),
      people: peopleIn(view),
    };
    const record: RunRecord = { ...listed, state, scope };
    await updateRunRecord(deps.redis, record);
    const pass = signPass(deps.passKey, {
      target: repoPath(run.subject.repo),
      subject: run.subject.key,
      task: run.task,
      run: name,
      tools: [...toolsOf(run.task)],
      expires: listed.expires,
    });
    const gitToken = await deps.mint(run.subject.repo, { contents: "read" });

    const asked = Date.now();
    const { sandbox, found } = await deps.sandboxes.getOrCreate(sandboxName(run.subject), {
      egress: egressOf(deps, pass, gitToken, deps.serverUrl),
      idleMs: IDLE_MS,
      setup: setupOf(run.subject, deps.serverUrl),
    });
    await log(`sandbox ${found} in ${String(Date.now() - asked)} ms`);
    // A new session has its whole idle time ahead; a running one gets it again from now.
    if (found === "running") {
      await sandbox.extend(IDLE_MS).catch((error: unknown) => log(`sandbox not extended: ${String(error)}`));
    }
    // The run this one replaces stops: its agent is killed, and its end is this launch's to make,
    // as its wrapper's would carry this run's pass, which the firewall now adds.
    const replaced = (await sandboxRunsOn(deps.redis, run.subject)).filter((other) =>
      start.replaces.some((r) => r.id === other.id),
    );
    const replaces = replaced.find((other) => other.command !== undefined)?.command;
    const command = await sandbox.run(`exec node ${DIR}/run.mjs`, {
      files: [
        { path: `${DIR}/run.mjs`, content: WRAPPER },
        { path: `${DIR}/prompt.md`, content: promptOf(record, earlier) },
        {
          path: `${DIR}/mcp.json`,
          content: JSON.stringify({
            mcpServers: { asf: { type: "http", url: `https://${deps.host}/api/asf/mcp` } },
          }),
        },
        {
          path: `${DIR}/run.json`,
          content: JSON.stringify({
            run: name,
            end: `https://${deps.host}/api/asf/end`,
            cwd: CHECKOUT,
            minutes: sandboxMinutes(run.task) ?? 0,
            args: copilotArgs(run.subject, deps),
            env: { COPILOT_GITHUB_TOKEN: COPILOT_DUMMY, COPILOT_AUTO_UPDATE: "false" },
          }),
        },
      ],
      ...(replaces ? { replaces } : {}),
    });
    await updateRunRecord(deps.redis, { ...record, command });
    await log(`agent started in ${String(Date.now() - since)} ms`);
    for (const other of replaced) await finishRun(deps, router, other.id, { result: "cancelled" });
  } catch (error) {
    await log(`launch failed: ${String(error)}`);
    console.error(`The launch of ${run.task} on ${describeSubject(run.subject)} failed:`, error);
    await finishRun(deps, router, run.runId, { result: "failed" });
  }
}

/** How the agent ended, as its wrapper posts it; `output` is the end of what it printed. */
export type Ending = { result: Result; exitCode?: number; output?: string };

const ENDED_MS = 24 * 3600_000;

/** The mark of a run that has ended, which revokes its pass. */
const endedKey = (run: string) => `asf-ended-${run}`;

/**
 * The run a pass names, while it is at work: known, listed on its subject, agreeing with the pass,
 * and not ended. Else why not, in words that hold no secret.
 */
export async function activeRun(redis: Redis, pass: Pass): Promise<RunRecord | string> {
  const id = Number(/^(\d+)-1$/.exec(pass.run)?.[1] ?? NaN);
  const record = Number.isNaN(id) ? undefined : await readRunRecord(redis, id);
  const agrees =
    record !== undefined &&
    repoPath(record.subject.repo) === pass.target &&
    record.subject.key === pass.subject &&
    record.task === pass.task;
  if (!record || !agrees) return `the pass's run ${pass.run} is unknown`;
  if ((await command(redis, "GET", endedKey(pass.run))) !== null) return `run ${pass.run} has ended`;
  if (!(await sandboxRunsOn(redis, record.subject)).some((run) => run.id === id)) {
    return `run ${pass.run} is no longer at work`;
  }
  return record;
}

/**
 * Ends run `id` once, whoever asks first: takes it off its subject's runs at work, and wraps it up
 * as a run's end on Actions does (lib/base.ts end), with its retry and pending input. Its run log
 * gets the agent's output, what the end did, and the run's timings.
 */
export async function finishRun(
  deps: SandboxDeps,
  router: RouterContext,
  id: number,
  ending: Ending,
  secrets: readonly string[] = [],
): Promise<string> {
  const record = await readRunRecord(deps.redis, id);
  if (!record) return `Ignored: run ${String(id)} is unknown.`;
  const run = runOf(record);
  const name = runName(run);
  const once = await command(deps.redis, "SET", endedKey(name), "1", "NX", "PX", String(ENDED_MS));
  if (once !== "OK") return `Ignored: ${name} has ended already.`;
  const store = storeOf(deps.redis, record);
  const log = (line: string) => store.log(line).catch(() => undefined);
  if (ending.output) await log(`agent output:\n${masked(ending.output.trim(), secrets)}`);
  await log(
    `agent ended: ${ending.result}${ending.exitCode === undefined ? "" : ` (exit ${String(ending.exitCode)})`}`,
  );
  await underLock(deps.redis, record.subject, () => dropSandboxRun(deps.redis, record.subject, id));
  const errors = await end(run, {
    gh: router.target,
    trackers: router.trackers,
    asf: router.asf,
    router,
    redis: deps.redis,
    appLogin: router.appLogin,
    state: record.state,
    result: ending.result,
    tools: store,
  });
  const messages = errors.map((error) => masked(String(error), secrets).split("\n")[0] ?? "");
  await log(errors.length ? `end failed: ${messages.join("; ")}` : "end ok");
  await log(timings(await readRunLog(deps.redis, name).catch(() => []), Date.parse(record.startedAt)));
  return `Ended ${name} on ${describeSubject(record.subject)}: ${ending.result}${errors.length ? `, ${String(errors.length)} errors` : ""}.`;
}

/** The run's timings, from its log's lines, each in seconds since the router started it. */
export function timings(lines: string[], since: number): string {
  const at = (pattern: RegExp) => {
    const line = lines.find((l) => pattern.test(l.slice(l.indexOf(" ") + 1)));
    return line === undefined
      ? "none"
      : `${((Date.parse(line.slice(0, line.indexOf(" "))) - since) / 1000).toFixed(1)} s`;
  };
  return [
    "timings from the route:",
    `sandbox ${at(/^sandbox (created|resumed|running) in/)}`,
    `agent ${at(/^agent started/)}`,
    `first tool call ${at(/^asf \w+ /)}`,
    `reply ${at(/^asf reply ok/)}`,
    `end ${at(/^end (ok|failed)/)}`,
  ].join(", ");
}
