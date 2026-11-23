// The `gh` first on the agent's PATH, which lib/run-log.ts installs: runs the real gh with the same
// arguments, stdin, stdout, stderr and exit code, and logs each call's start and end to the run log.
// Usage: node gh-log.ts <real gh> <run log> <gh's arguments...>
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { constants } from "node:os";

/** Longer arguments, such as a `--body`, are cut to this many characters, so the log stays small. */
const MAX_ARG = 80;

/** The arguments as the log shows them: quoted when they hold a space or a quote, long ones cut. */
function showArgs(args: string[]): string {
  return args
    .map((arg) => (arg.length > MAX_ARG ? `${arg.slice(0, MAX_ARG)}…` : arg))
    .map((arg) => (/[\s"']/.test(arg) || arg === "" ? JSON.stringify(arg) : arg))
    .join(" ");
}

const [real = "gh", log = "", ...args] = process.argv.slice(2);
const shown = showArgs(args);
const write = (line: string) => {
  try {
    appendFileSync(log, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The log is only for timing: gh runs all the same.
  }
};

const started = Date.now();
write(`gh start ${shown}`);
const child = spawn(real, args, { stdio: "inherit" });
const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
for (const signal of forwarded) process.on(signal, () => child.kill(signal));
const end = (status: number) => {
  write(`gh end ${String(status)} ${String(Date.now() - started)}ms ${shown}`);
};
child.on("error", (error) => {
  console.error(`gh: ${error.message}`);
  end(127);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (signal) {
    end(128 + constants.signals[signal]);
    // Die of the same signal, as gh did.
    for (const forward of forwarded) process.removeAllListeners(forward);
    process.kill(process.pid, signal);
    return;
  }
  end(code ?? 0);
  process.exit(code ?? 0);
});
