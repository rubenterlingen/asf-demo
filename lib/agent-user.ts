// The agent's own OS user (Q200, Q228): on a runner, the agent's CLI runs as a user of its own,
// without sudo rights, so it can't read the runner's environment and its tokens. The runner's home
// and RUNNER_TEMP are its own (0700); the agent works in a folder outside both, the agent's folder
// (lib/env.ts stepFiles), and sees the factory's files through a read-only view of them. The runner
// shares what the agent works in with that user through ACLs, never runs git in the agent's
// checkout (its config is the agent's), and after each task ends every process of that user, a
// stopped agent that didn't exit among them. A plan beside a working task runs as a second user of
// its own (Q272), in a folder of its own, so neither agent reads the other's MCP config and its
// bearer. runner/bin/agent-user.sh sets both users up; without them, as in a local run, the agent
// runs as the runner does. Linux only: sudo, setfacl and pkill.
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * The OS user the agent runs as, by its name, and where it sees the factory's files: `factory.to`
 * in place of `factory.from`, the runner's own path, which the agent can't reach.
 */
export type AgentUser = { name: string; factory?: { from: string; to: string } };

/**
 * The agent's own user, as FACTORY_AGENT_USER names it, or the plan beside a working task's, as
 * FACTORY_PLAN_USER does (`variable`), and its view of `factoryRoot` (FACTORY_AGENT_VIEW); none
 * runs the agent as the runner.
 */
export function agentUserFrom(
  env: NodeJS.ProcessEnv,
  factoryRoot?: string,
  variable: "FACTORY_AGENT_USER" | "FACTORY_PLAN_USER" = "FACTORY_AGENT_USER",
): AgentUser | undefined {
  const name = env[variable]?.trim();
  if (!name) return undefined;
  const view = env.FACTORY_AGENT_VIEW?.trim();
  return view && factoryRoot ? { name, factory: { from: factoryRoot, to: view } } : { name };
}

/** Where the agent's user sees `path`: in the view of the factory's files when it is one of them. */
export function seenBy(user: AgentUser | undefined, path: string): string {
  const factory = user?.factory;
  if (!factory) return path;
  if (path === factory.from) return factory.to;
  return path.startsWith(`${factory.from}/`) ? factory.to + path.slice(factory.from.length) : path;
}

/**
 * The variables beside the CLI's login that the agent's command keeps: none secret, and what a
 * runner behind a proxy, or with a CA of its own, needs to reach the agent's API.
 */
export const NETWORK = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
] as const;

/** The folder of the git that runs as the agent (useAgentGit), once the run has one. */
let shimDir: string | undefined;

/**
 * The runner's own PATH: without the git that runs as the agent (useAgentGit), so the runner's
 * own git, in its own clone, and the agent's PATH find the real one.
 */
export const runnerPath = (): string =>
  (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir !== shimDir)
    .join(delimiter);

/** The runner's PATH as the agent's user sees it. */
const pathFor = (user: AgentUser | undefined) =>
  runnerPath()
    .split(delimiter)
    .map((dir) => seenBy(user, dir))
    .join(delimiter);

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * How a shell command runs as `user`: through sudo, whose env_reset leaves the runner's environment
 * behind, with only the variables in `keep` and NETWORK beside `home` and the runner's PATH.
 */
export const asAgentUser =
  (user: AgentUser, home: string) =>
  (command: string, keep: readonly string[]): string =>
    [
      "sudo -n -u",
      user.name,
      `--preserve-env=${[...keep, ...NETWORK].join(",")}`,
      "-- env",
      `HOME=${quote(home)}`,
      `PATH=${quote(pathFor(user))}`,
      command,
    ].join(" ");

/** What Sandcastle's git calls take for the checkout's identity: the agent's is the agent's to write. */
const HOST_IDENTITY = { name: "factory", email: "factory@localhost" };

/**
 * The environment of Sandcastle's own git calls in the agent's checkout, which run as the agent
 * (useAgentGit): a second layer, which only reads the checkout. The checkout's config is the agent's,
 * so what would run a program of its, or hand a credential to one, is set on the command line,
 * which wins over every config file, those a config includes among them: no fsmonitor, no hooks
 * and no credential helper; and an identity of the runner's, as Sandcastle writes the checkout's
 * into a shell command. No system config, and as the global one `globalConfig`, a file of the
 * runner's own that only Sandcastle writes, so neither's includes count; nothing fetched from a
 * remote the agent's config names (GIT_NO_LAZY_FETCH).
 */
export function hostGitEnv(globalConfig: string): Record<string, string> {
  const pinned = [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
    ["credential.helper", ""],
    ["user.name", HOST_IDENTITY.name],
    ["user.email", HOST_IDENTITY.email],
  ];
  return {
    GIT_CONFIG_PARAMETERS: pinned.map(([key = "", value = ""]) => `'${key}'='${value}'`).join(" "),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * The variables of a caller's git that the agent's git keeps: how Sandcastle pins the repo and its
 * own config overrides, none secret.
 */
const GIT_PASSED = [
  "GIT_CONFIG_COUNT=*",
  "GIT_CONFIG_KEY_*",
  "GIT_CONFIG_VALUE_*",
  "GIT_DIR=*",
  "GIT_COMMON_DIR=*",
  "GIT_WORK_TREE=*",
  "GIT_INDEX_FILE=*",
  "GIT_ALLOW_PROTOCOL=*",
  "LC_ALL=*",
];

/** The first executable `name` on `path`. */
function onPath(name: string, path: string): string {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // Not here.
    }
  }
  throw new Error(`${name} is not on PATH.`);
}

/** An OS user's git, as useAgentGit runs it: the user, its home, and its global config. */
type GitUser = { user: AgentUser; home: string; globalConfig: string };

/** The command that runs the real `git` as `as`, with GIT_PASSED's variables and hostGitEnv's. */
const gitAs = (as: GitUser, git: string): string =>
  [
    "exec sudo -n -u",
    quote(as.user.name),
    "-- env",
    ...Object.entries({ HOME: as.home, PATH: pathFor(as.user), ...hostGitEnv(as.globalConfig) }).map(
      ([name, value]) => quote(`${name}=${value}`),
    ),
    '"${passed[@]}"',
    quote(git),
    '"$@"',
  ].join(" ");

/**
 * No git process runs as the runner with the agent's checkout as its repo (Q228): from here on,
 * `git` on the runner's PATH, which Sandcastle and the shells it starts find, is a script in
 * `files.shim` that runs the real git as `user`, through sudo, with the agent's `home`, the
 * agent's PATH, the variables in GIT_PASSED and hostGitEnv's, and none of the runner's tokens. So
 * what the agent's config names, a filter, an external diff, a pager or an ssh command among it,
 * runs as the agent. hostGitEnv stays as a second layer: its identity keeps a name the agent wrote
 * out of the shell Sandcastle hands it to. Its global config, `files.globalConfig`, is the agent's
 * to write, as Sandcastle writes it through that git; it trusts every folder, as the checkout and
 * a question's folder are the runner's. In `beside.dir`, the folder of the plan beside a working
 * task, it runs as that plan's own user instead, with its home and a global config of its own.
 * Only PATH changes in the runner's environment: the runner's own git, and the agent's PATH, take
 * runnerPath, which leaves the script out.
 */
export async function useAgentGit(
  user: AgentUser,
  home: string,
  files: { shim: string; globalConfig: string },
  beside?: { user: AgentUser; home: string; dir: string; globalConfig: string },
): Promise<void> {
  const git = onPath("git", runnerPath());
  for (const as of [{ user, ...files }, ...(beside ? [beside] : [])]) {
    // In a folder of its own that the user may write: git writes `config.lock` beside the file and
    // renames it, so write access to the file alone isn't enough (Sandcastle runs `git config --global`).
    await mkdir(dirname(as.globalConfig), { recursive: true });
    await writeFile(as.globalConfig, "[safe]\n\tdirectory = *\n");
    await shareWithAgentUser(as.user, [dirname(as.globalConfig)]);
  }
  const script = [
    "#!/bin/bash",
    "# Runs git as the agent's own user, or in the plan beside's folder as its (lib/agent-user.ts useAgentGit).",
    "passed=()",
    "while IFS= read -r -d '' entry; do",
    `  case "$entry" in ${GIT_PASSED.join("|")}) passed+=("$entry") ;; esac`,
    "done < <(env -0)",
    ...(beside
      ? [
          `case "$(pwd -P)/" in ${quote(`${realpathSync(beside.dir)}/`)}*)`,
          `  ${gitAs(beside, git)} ;;`,
          "esac",
        ]
      : []),
    gitAs({ user, home, globalConfig: files.globalConfig }, git),
    "",
  ].join("\n");
  await mkdir(files.shim, { recursive: true });
  await writeFile(join(files.shim, "git"), script, { mode: 0o755 });
  shimDir = files.shim;
  process.env.PATH = `${files.shim}${delimiter}${runnerPath()}`;
}

/** A command as the runner starts it: the file, its arguments and its environment. */
export type Command = { file: string; args: string[]; env: NodeJS.ProcessEnv };

/**
 * How the runner starts `command` as the agent: as its own user through sudo when it has one, as
 * the runner otherwise, with `home` as HOME either way. What the agent can change, its checkout's
 * git config among it, is read only by commands that run this way.
 */
export type AsAgent = (command: string, args: readonly string[]) => Command;

export const asAgent =
  (user: AgentUser | undefined, home: string): AsAgent =>
  (command, args) =>
    user
      ? {
          file: "sudo",
          args: [
            "-n",
            "-u",
            user.name,
            "--",
            "env",
            `HOME=${home}`,
            `PATH=${pathFor(user)}`,
            command,
            ...args,
          ],
          env: process.env,
        }
      : { file: command, args: [...args], env: { ...process.env, HOME: home } };

/** Runs `command` as the agent, in `cwd`: its output. */
export async function runAsAgent(
  as: AsAgent,
  command: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const { file, args: argv, env } = as(command, args);
  return (await exec(file, argv, { cwd, env, maxBuffer: 64 * 1024 * 1024, ...(signal ? { signal } : {}) }))
    .stdout;
}

/**
 * Shares `paths` with `user`, read and write, and what is later made in their folders with both
 * users: a default ACL on each folder. Each path must exist, and be the runner's.
 */
export async function shareWithAgentUser(user: AgentUser, paths: readonly string[]): Promise<void> {
  const self = userInfo().username;
  for (const path of paths) {
    const folder = statSync(path).isDirectory();
    const entries = [`u:${user.name}:rwX`, ...(folder ? [`d:u:${user.name}:rwX`, `d:u:${self}:rwX`] : [])];
    await exec("setfacl", [...(folder ? ["-R"] : []), "-m", entries.join(","), path]);
  }
}

/** How many times stopAgentUser kills before it gives up on a user that keeps starting processes. */
const KILLS = 5;

/**
 * Ends every process of `user`: what the agent left running, and an agent that didn't stop. It
 * kills until none is left, as a process may start another while it dies, at most KILLS times.
 */
export async function stopAgentUser(user: AgentUser): Promise<void> {
  // pkill and pgrep exit with 1 when nothing matched.
  const none = (error: unknown) => (error as { code?: unknown }).code === 1;
  for (let kill = 0; kill < KILLS; kill++) {
    try {
      await exec("sudo", ["-n", "pkill", "-KILL", "-u", user.name]);
    } catch (error) {
      if (!none(error)) throw error;
    }
    try {
      await exec("sudo", ["-n", "pgrep", "-u", user.name]);
    } catch (error) {
      if (none(error)) return;
      throw error;
    }
  }
  throw new Error(`${user.name} still had processes after ${String(KILLS)} kills.`);
}
