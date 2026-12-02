// Stands in for `sudo` on a runner, for a job whose agent runs as its own OS user. It logs each
// call to FAKE_SUDO_DIR/calls, one line each. It runs a command as sudo's env_reset does: with only
// the variables `--preserve-env` names, beside the test's own (FAKE_*, coverage). `pkill -u <user>`
// kills every process it started as that user.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_SUDO_DIR ?? "";
mkdirSync(dir, { recursive: true });
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls"), `${args.join(" ")}\n`);

let user = "root";
const keep: string[] = [];
let at = 0;
for (; at < args.length; at++) {
  const arg = args[at] ?? "";
  if (arg === "-n") continue;
  if (arg === "-u") {
    user = args[++at] ?? "";
    continue;
  }
  if (arg.startsWith("--preserve-env=")) {
    keep.push(...arg.slice("--preserve-env=".length).split(","));
    continue;
  }
  if (arg === "--") at++;
  break;
}
const [command = "", ...rest] = args.slice(at);
const pids = (name: string) => join(dir, `pids-${name}`);

if (command === "pkill") {
  const name = rest[rest.indexOf("-u") + 1] ?? "";
  const file = pids(name);
  for (const pid of existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  writeFileSync(file, "");
  process.exit(0);
}

if (command === "pgrep") {
  const file = pids(rest[rest.indexOf("-u") + 1] ?? "");
  const alive = (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []).filter(
    (pid) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch {
        return false;
      }
    },
  );
  if (alive.length) console.log(alive.join("\n"));
  process.exit(alive.length ? 0 : 1);
}

const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => keep.includes(name) || name.startsWith("FAKE_") || name === "NODE_V8_COVERAGE",
  ),
);
const child = spawn(command, rest, { stdio: "inherit", env });
appendFileSync(pids(user), `${String(child.pid)}\n`);
child.on("exit", (code) => process.exit(code ?? 1));
