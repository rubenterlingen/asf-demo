// A Model Context Protocol server over stdio, tools only: newline-delimited JSON-RPC 2.0 on stdin
// and stdout, as the MCP spec's stdio transport has it. Node's own modules only, like the rest of
// lib: the runner's Begin and End run before the packages are installed.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** A tool as `tools/list` describes it to the agent. */
export type ToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };

/** A tool call's answer: its text, and whether it is an error the agent should read as one. */
export type ToolAnswer = { text: string; isError?: boolean };

export type ToolServer = {
  name: string;
  version: string;
  list: () => ToolDefinition[];
  call: (name: string, args: Record<string, unknown>) => Promise<ToolAnswer>;
};

/** The protocol versions this server speaks, newest first: it answers a client's own when it has it. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Message = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown };

/** Serves `server` on `input` and `output` until `input` ends; resolves then. */
export function serveMcp(server: ToolServer, input: Readable, output: Writable): Promise<void> {
  const send = (message: Record<string, unknown>) => {
    output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const answer = async (message: Message): Promise<unknown> => {
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return {
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1],
          capabilities: { tools: {} },
          serverInfo: { name: server.name, version: server.version },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: server.list() };
      case "tools/call": {
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const { text, isError } = await server.call(String(params.name), args);
        return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
      }
      default:
        throw Object.assign(new Error(`Method not found: ${String(message.method)}`), { code: -32601 });
    }
  };

  // Calls are answered one at a time, in order, so two writes never race.
  let queue = Promise.resolve();
  const lines = createInterface({ input });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        send({ id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      // A notification, as notifications/initialized, gets no answer.
      if (message.id === undefined || message.id === null) return;
      try {
        send({ id: message.id, result: await answer(message) });
      } catch (error) {
        const code = (error as { code?: number }).code ?? -32603;
        send({ id: message.id, error: { code, message: (error as Error).message } });
      }
    });
  });
  return new Promise((done) => {
    lines.on("close", () => {
      void queue.then(done);
    });
  });
}
