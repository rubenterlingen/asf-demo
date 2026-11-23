// The run log: Sandcastle's own log with a timestamp on every line, beside a start and an end line
// for each `gh` call the agent makes (lib/gh-log.ts). Sandcastle has no option to stamp its lines,
// so it logs to a file of its own, which this copies into the run log as it grows. A run log's
// permission denials are read here too, for the live test.
import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/** How often Sandcastle's log is copied: the precision of its lines' timestamps. */
const COPY_MS = 100;

export type RunLog = {
  /** Where Sandcastle logs. */
  sandcastleLog: string;
  /** What the agent's environment adds: PATH with the `gh` wrapper first, when there is a gh. */
  env: Record<string, string>;
  /** Copies the rest of Sandcastle's log and removes its temporary files. */
  close: () => void;
};

export function openRunLog(logFile: string): RunLog {
  mkdirSync(dirname(logFile), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "asf-run-log-"));
  const sandcastleLog = join(dir, "sandcastle.log");
  const copy = copier(sandcastleLog, logFile);
  const timer = setInterval(copy.drain, COPY_MS);
  // A cancelled run exits without waiting for Sandcastle to return: copy what it logged by then.
  process.on("exit", copy.flush);
  return {
    sandcastleLog,
    env: ghWrapper(join(dir, "bin"), logFile),
    close: () => {
      clearInterval(timer);
      process.off("exit", copy.flush);
      copy.flush();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Copies `from` into `to` line by line, each line stamped with the time it first appeared. */
function copier(from: string, to: string): { drain: () => void; flush: () => void } {
  let offset = 0;
  let partial = "";
  let partialAt = "";
  const decoder = new TextDecoder();
  const drain = () => {
    let size: number;
    try {
      size = statSync(from).size;
    } catch {
      return; // Sandcastle hasn't logged yet.
    }
    if (size <= offset) return;
    const buffer = Buffer.alloc(size - offset);
    const fd = openSync(from, "r");
    try {
      offset += readSync(fd, buffer, 0, buffer.length, offset);
    } finally {
      closeSync(fd);
    }
    const now = new Date().toISOString();
    const lines = (partial + decoder.decode(buffer, { stream: true })).split("\n");
    const firstAt = partial ? partialAt : now;
    partialAt = partial && lines.length === 1 ? partialAt : now;
    partial = lines.pop() ?? "";
    if (lines.length) appendFileSync(to, lines.map((line, i) => stamp(i ? now : firstAt, line)).join(""));
  };
  const flush = () => {
    drain();
    if (partial) appendFileSync(to, stamp(partialAt, partial));
    partial = "";
  };
  return { drain, flush };
}

const stamp = (at: string, line: string) => `${`${at} ${line}`.trimEnd()}\n`;

/** Installs the `gh` wrapper in `bin`, around the gh on PATH, and returns the PATH that puts it first. */
function ghWrapper(bin: string, logFile: string): Record<string, string> {
  const path = process.env.PATH ?? "";
  const real = path
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, "gh"))
    .find(isExecutable);
  if (!real) return {};
  mkdirSync(bin);
  const argv = [process.execPath, join(import.meta.dirname, "gh-log.ts"), real, logFile];
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec ${argv.map(quote).join(" ")} "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  return { PATH: `${bin}${delimiter}${path}` };
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * What an agent says when it was refused a permission: Copilot CLI's denial and the agent's own
 * account of it, and Claude Code's. The log holds the agent's words and tool calls, not what the
 * tools returned, so the agent's account is often all there is.
 */
const DENIAL =
  /permission denied|no interactive (?:user )?(?:response|approval)|denied (?:every|each|all|any|the|my) (?:read|write|access|request|tool)|requested permissions? to|haven't granted it/i;

/** The lines of run log `log` that say the agent was denied a permission, without their time. */
export const permissionDenials = (log: string): string[] =>
  log
    .split("\n")
    .map((line) => line.replace(/^\S+Z /, ""))
    .filter((line) => DENIAL.test(line));
