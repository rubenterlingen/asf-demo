// Starts the factory tool server (lib/tools/server.ts) as the agent's CLI does, over stdio, against the
// fakes, and talks MCP to it: a test calls the tools as an agent would.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { connectAsApp, type Permissions } from "../../lib/github.ts";
import { parseRepo } from "../../lib/subject.ts";
import { TOOLS_TOKEN } from "../../lib/tools/config.ts";
import type { ToolScope } from "../../lib/tools/scope.ts";
import { APP_KEYS, CLIENT_ID } from "./fake-github.ts";
import { REPO, type World } from "./world.ts";

const ROOT = resolve(import.meta.dirname, "../..");

/** The run's reply tag in the scope the tests start the server with. */
export const REPLY_TAG = "<!-- factory-reply 9001-1 2026-01-01T00:00:00.000Z task=test -->";

/**
 * Triage's run through its factory tools: the reply, then a hand-off to each task. A reply that hands
 * the input on to a comment response leaves it unanswered.
 */
export const triaged = (reply: string, ...tasks: string[]) => ({
  tools: {
    calls: [
      {
        name: "reply",
        args: { text: reply, ...(tasks.includes("comment-response") ? { leaves_input: true } : {}) },
      },
      ...tasks.map((task) => ({ name: "hand_off", args: { task } })),
    ],
  },
});

export type ToolResult = { text: string; isError: boolean };

export class Tools {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, (message: Record<string, unknown>) => void>();
  private next = 1;
  readonly scope: ToolScope;
  stderr = "";

  private constructor(child: ChildProcessWithoutNullStreams, scope: ToolScope) {
    this.child = child;
    this.scope = scope;
    child.stderr.on("data", (chunk: Buffer) => (this.stderr += chunk.toString()));
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      const id = message.id as number;
      this.waiting.get(id)?.(message);
      this.waiting.delete(id);
    });
  }

  /**
   * Starts the server for a run of `scope.task` on ticket or PR `scope.key` of the target repo, with
   * an installation token of the App's limited to `permissions`, Begin's by default, and says hello
   * as an MCP client does.
   */
  static async start(
    world: World,
    scope: Partial<ToolScope> & { task: string; key: string },
    env: Record<string, string> = {},
    permissions: Permissions = TOOLS_TOKEN,
  ): Promise<Tools> {
    const { token } = await connectAsApp({
      apiUrl: world.gh.url,
      clientId: CLIENT_ID,
      privateKey: APP_KEYS.privateKey,
      repo: parseRepo(REPO),
      permissions,
    });
    const { key, ...rest } = scope;
    const full: ToolScope = {
      run: "9001-1",
      subject: { repo: parseRepo(REPO), key },
      apiUrl: world.gh.url,
      serverUrl: "https://github.com",
      replyTag: REPLY_TAG,
      branch: `agent/${key}`,
      runLog: join(world.dir, "run.log"),
      journal: join(world.dir, "tools-journal.jsonl"),
      failFile: join(world.dir, "tools-failed"),
      ...rest,
    };
    const scopeFile = join(world.dir, "tools-scope.json");
    writeFileSync(scopeFile, JSON.stringify(full));
    const child = spawn(process.execPath, [join(ROOT, "lib/tools/server.ts"), scopeFile], {
      cwd: world.dir,
      env: {
        PATH: process.env.PATH,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        ...world.env,
        FACTORY_TOOLS_TOKEN: token,
        ...env,
      },
    });
    const tools = new Tools(child, full);
    await tools.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    tools.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return tools;
  }

  request(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const id = this.next++;
    return new Promise((done, fail) => {
      this.waiting.set(id, done);
      this.child.once("exit", () => {
        fail(new Error(`The tool server exited: ${this.stderr}`));
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** The names of the tools the server offers. */
  async list(): Promise<string[]> {
    const { result } = (await this.request("tools/list")) as { result: { tools: { name: string }[] } };
    return result.tools.map((tool) => tool.name).sort();
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const { result } = (await this.request("tools/call", { name, arguments: args })) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError ?? false };
  }

  /** The run log's lines, without their time. */
  get log(): string[] {
    return existsSync(this.scope.runLog)
      ? readFileSync(this.scope.runLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => line.replace(/^\S+ /, ""))
      : [];
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((done) => this.child.once("exit", done));
    this.child.stdin.end();
    await exited;
  }
}
