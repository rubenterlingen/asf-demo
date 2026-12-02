// Starts the run's factory tool server (lib/tools/server.ts) as the runner does, in this process,
// serves one task's tools against the fakes, and talks MCP to it over HTTP, with the run's bearer,
// as the agent's CLI does: a test calls the tools as an agent would.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, connectAsApp, type Permissions } from "../../lib/github.ts";
import { parseRepo } from "../../lib/subject.ts";
import { TOOLS_TOKEN } from "../../lib/tools/config.ts";
import type { ToolServer } from "../../lib/tools/mcp.ts";
import type { ToolScope } from "../../lib/tools/scope.ts";
import { startToolServer, taskTools, type ToolHost } from "../../lib/tools/server.ts";
import { ACTIONS_TOKEN, APP_KEYS, BOT_LOGIN, CLIENT_ID, FACTORY_REPO } from "./fake-github.ts";
import { REPO, type World } from "./world.ts";

/** The run's reply tag in the scope the tests start the server with. */
export const REPLY_TAG = "<!-- factory-reply 9001-1 2026-01-01T00:00:00.000Z task=test -->";

export type ToolResult = { text: string; isError: boolean };

/** What a test gives the task's tools beside its scope. */
export type TaskOptions = {
  /** The run's other secret values, which no write may hold. */
  secrets?: string[];
  /** What prepare_checkout runs, for a task that may change code. */
  prepareCheckout?: () => Promise<string>;
  /** Gives the task the factory's runs, as a plan's has: where their logs are. */
  runs?: true;
};

export class Tools {
  private next = 1;
  readonly scope: ToolScope;
  readonly host: ToolHost;
  /** The task's tools the server serves. */
  readonly task: ToolServer;
  /** The task's bearer. */
  readonly bearer: string;

  private constructor(host: ToolHost, scope: ToolScope, task: ToolServer, bearer: string) {
    this.host = host;
    this.scope = scope;
    this.task = task;
    this.bearer = bearer;
  }

  /**
   * Starts the server for a run of `scope.task` on ticket or PR `scope.key` of the target repo, with
   * an installation token of the App's limited to `permissions`, Begin's by default, and says hello
   * as an MCP client does.
   */
  static async start(
    world: World,
    scope: Partial<ToolScope> & { task: string; key: string },
    options: TaskOptions = {},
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
      runName: "9001-1",
      run: { subject: { repo: parseRepo(REPO), key }, first: true, done: [] },
      subject: { repo: parseRepo(REPO), key },
      apiUrl: world.gh.url,
      serverUrl: "https://github.com",
      replyTag: REPLY_TAG,
      branch: `agent/${key}`,
      app: BOT_LOGIN,
      runLog: join(world.dir, "run.log"),
      journal: join(world.dir, "tools-journal.jsonl"),
      failFile: join(world.dir, "tools-failed"),
      ...rest,
    };
    const host = await startToolServer();
    const task = taskTools({
      scope: full,
      token,
      secrets: options.secrets ?? [],
      env: world.env,
      ...(options.runs
        ? { runs: { gh: connect({ apiUrl: world.gh.url, token: ACTIONS_TOKEN }), repo: FACTORY_REPO } }
        : {}),
      ...(options.prepareCheckout ? { prepareCheckout: options.prepareCheckout } : {}),
    });
    const tools = new Tools(host, full, task, host.serve(task) ?? "");
    await tools.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    await tools.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    return tools;
  }

  /** POSTs `body` to the server with `bearer`, the run's by default. */
  post(body: unknown, bearer: string | null = this.bearer): Promise<Response> {
    return fetch(this.host.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
      },
      body: JSON.stringify(body),
    });
  }

  async request(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const response = await this.post({ jsonrpc: "2.0", id: this.next++, method, params });
    if (!response.ok) throw new Error(`The tool server answered ${String(response.status)}.`);
    return (await response.json()) as Record<string, unknown>;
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
    await this.host.stop();
  }
}
