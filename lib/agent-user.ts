// The agent's own OS user (Q200, Q228): on a runner, the agent's CLI runs as a user of its own,
// without sudo rights, so it can't read the runner's environment and its tokens. The runner's home
// and RUNNER_TEMP are its own (0700); the agent works in a folder outside both, the agent's folder
// (lib/env.ts stepFiles), and sees the factory's files through a read-only view of them. The runner
// shares what the agent works in with that user through ACLs, never runs git in the agent's
// checkout (its config is the agent's), and after each task ends every process of that user, a
// stopped agent that didn't exit among them. runner/bin/agent-user.sh sets the user up; without
// one, as in a local run, the agent runs as the runner does. Linux only: sudo, setfacl and pkill.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * The OS user the agent runs as, by its name, and where it sees the factory's files: `factory.to`
 * in place of `factory.from`, the runner's own path, which the agent can't reach.
 */
export type AgentUser = { name: string; factory?: { from: string; to: string } };

/**
 * The agent's own user, as FACTORY_AGENT_USER names it, and its view of `factoryRoot`
 * (FACTORY_AGENT_VIEW); none runs the agent as the runner.
 */
export function agentUserFrom(env: NodeJS.ProcessEnv, factoryRoot?: string): AgentUser | undefined {
  const name = env.FACTORY_AGENT_USER?.trim();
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

/** The runner's PATH as the agent's user sees it. */
const pathFor = (user: AgentUser | undefined) =>
  (process.env.PATH ?? "")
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
 * The environment of git commands the runner runs in the agent's checkout without the agent's own
 * user, as Sandcastle's own calls there, which only read it. The checkout's config is the agent's,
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
): Promise<string> {
  const { file, args: argv, env } = as(command, args);
  return (await exec(file, argv, { cwd, env, maxBuffer: 64 * 1024 * 1024 })).stdout;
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
