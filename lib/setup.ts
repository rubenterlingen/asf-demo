// The target repo's own setup: its package.json script `factory:setup`, which the runner runs in the
// target checkout at most once per job for a task that may change code and run the repo's checks
// (`setup` in lib/tasks.ts): before implement's agent, or when the agent calls prepare_checkout. The
// agent then finds the repo's tools in place, such as its browsers for e2e tests. Plan and review
// never get it, as a setup can take minutes. The factory knows no repo's tools: the repo names
// them. The script is target code, which the agent may have changed by then (plan works in the
// checkout first), so with an agent user it runs as that user, through sudo like the agent and
// never as the runner (docs/adr/0001); without one, as the runner, with the run's environment
// minus the factory's secrets.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AsAgent } from "./agent-user.ts";

/** The package.json script a target repo sets itself up with. */
export const SETUP_SCRIPT = "factory:setup";

/** The package managers corepack puts on PATH (runner/action/action.yml), by `packageManager`'s name. */
const MANAGERS = ["npm", "pnpm", "yarn"];

/**
 * The environment without the factory's secrets: the App's key and the tokens Begin holds or exports, Jira's
 * and Redis's credentials, Actions' own, and the files that set later steps' environment and
 * outputs. A name that says token, secret, password or private key goes too, whatever it is.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const secret = (name: string) =>
    /^(FACTORY_|JIRA_|KV_|ACTIONS_|INPUT_)/.test(name) ||
    /^GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$/.test(name) ||
    /TOKEN|SECRET|PASSWORD|PRIVATE_KEY/i.test(name);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secret(name)));
}

/** The command that runs `factory:setup`, with the package manager `packageManager` names, as `pnpm@9.1.0`. */
function setupCommand(packageManager: unknown): [string, string[]] {
  const manager = typeof packageManager === "string" ? packageManager.split("@")[0] : "npm";
  if (!manager || !MANAGERS.includes(manager)) {
    throw new Error(
      `packageManager is ${String(packageManager)}: ${SETUP_SCRIPT} runs with npm, pnpm or yarn.`,
    );
  }
  return [manager, ["run", SETUP_SCRIPT]];
}

/**
 * Runs the target's `factory:setup` in `checkout`, when its package.json has one, with `env` without
 * the factory's secrets. With `as`, the agent user's way of running a command, it runs as the
 * agent user instead, in its home and with its own environment. Its output goes to the job's log and, each line with its time, to the run log
 * `logFile`. A setup that fails throws, which fails Begin: the agent never starts.
 */
export async function runSetup(
  checkout: string,
  logFile: string,
  env: NodeJS.ProcessEnv,
  as?: AsAgent,
): Promise<void> {
  const file = join(checkout, "package.json");
  const pkg = existsSync(file)
    ? (JSON.parse(await readFile(file, "utf8")) as {
        packageManager?: unknown;
        scripts?: Record<string, unknown>;
      })
    : undefined;
  if (typeof pkg?.scripts?.[SETUP_SCRIPT] !== "string") {
    console.log(`No ${SETUP_SCRIPT} in the target's package.json: skipped.`);
    return;
  }
  const [command, args] = setupCommand(pkg.packageManager);
  await mkdir(dirname(logFile), { recursive: true });
  stamped(logFile, [`${command} ${args.join(" ")}`]);
  const code = await new Promise<number | null>((done, fail) => {
    // No prompt to download the package manager: nobody answers it.
    const noPrompt = { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
    const run = as
      ? as("env", ["COREPACK_ENABLE_DOWNLOAD_PROMPT=0", command, ...args])
      : { file: command, args, env: { ...withoutSecrets(env), ...noPrompt } };
    const child = spawn(run.file, run.args, {
      cwd: checkout,
      env: run.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr]) {
      // Each stream's own partial line, so stdout and stderr don't splice into one.
      let partial = "";
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        process.stdout.write(text);
        const lines = (partial + text).split("\n");
        partial = lines.pop() ?? "";
        stamped(logFile, lines);
      });
      stream.on("end", () => {
        stamped(logFile, partial ? [partial] : []);
      });
    }
    child.on("error", fail);
    child.on("close", done);
  });
  if (code !== 0) {
    throw new Error(`${SETUP_SCRIPT} failed with exit code ${String(code)}: its output is in the run log.`);
  }
}

/** Says, in the job's log and the run log `logFile`, that `task` skips `factory:setup`. */
export async function skipSetup(task: string, logFile: string): Promise<void> {
  const line = `${task} skips ${SETUP_SCRIPT}.`;
  console.log(line);
  await mkdir(dirname(logFile), { recursive: true });
  stamped(logFile, [line]);
}

/** Appends `lines` to the run log `file`, each with the time it came, as the run log's lines have. */
function stamped(file: string, lines: string[]): void {
  const now = new Date().toISOString();
  if (lines.length) appendFileSync(file, lines.map((line) => `${`${now} ${line}`.trimEnd()}\n`).join(""));
}
