// Runs a scheduled entry point of runner/bin as its workflow does, against the fakes.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

export type BinResult = { code: number | null; output: string; summary: string };

/**
 * Starts `runner/bin/<script>` with only `env` beside PATH and coverage, and its step summary in
 * `summaryFile`; `onSpawn` gets the process.
 */
export function runBin(
  script: string,
  env: Record<string, string>,
  summaryFile: string,
  onSpawn?: (child: ChildProcess) => void,
): Promise<BinResult> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, "runner/bin", script)], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        GITHUB_STEP_SUMMARY: summaryFile,
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    onSpawn?.(child);
    child.on("close", (code) => {
      let summary = "";
      try {
        summary = readFileSync(summaryFile, "utf8");
      } catch {
        // No summary written.
      }
      done({ code, output, summary });
    });
  });
}
