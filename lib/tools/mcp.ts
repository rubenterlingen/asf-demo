// A Model Context Protocol server over HTTP, tools only: JSON-RPC 2.0 POSTed to one URL, answered
// as JSON, as the MCP spec's Streamable HTTP transport allows a server that streams nothing. It
// listens on 127.0.0.1 alone and answers only a bearer its caller knows, each with its own tools. Node's own modules
// only, like the rest of lib: the runner's Begin and End run before the packages are installed.
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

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

/** The path the server answers on. */
export const MCP_PATH = "/mcp";

/** The most a request's body may hold. */
const MAX_BODY = 8 * 1024 * 1024;

/** How long a request may take to arrive, headers and body: the agent's CLI sends each at once. */
const REQUEST_MS = 30_000;

/** How long a connection may wait idle for its next request. */
const KEEP_ALIVE_MS = 5_000;

/** How often the server looks for requests past their time. */
const CHECK_MS = 5_000;

type Message = { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown };

/** What `server` answers `message` with: its result, or a JSON-RPC error thrown with its code. */
async function answer(server: ToolServer, message: Message): Promise<unknown> {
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
}

/** The response to one message, or undefined for a notification, which gets none. */
async function respond(server: ToolServer, message: Message): Promise<Record<string, unknown> | undefined> {
  if (message.id === undefined || message.id === null) return undefined;
  try {
    return { jsonrpc: "2.0", id: message.id, result: await answer(server, message) };
  } catch (error) {
    const code = (error as { code?: number }).code ?? -32603;
    return { jsonrpc: "2.0", id: message.id, error: { code, message: (error as Error).message } };
  }
}

/** Whether `header` carries `bearer`, compared in constant time: never, with no bearer. */
export function authorized(header: string | undefined, bearer: string | undefined): boolean {
  if (!bearer) return false;
  const given = Buffer.from(header ?? "");
  const wanted = Buffer.from(`Bearer ${bearer}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** The request's body, or undefined when it is larger than MAX_BODY. */
async function bodyOf(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Answers with `status`, and `body` as JSON when given: true, once it is sent. */
function send(response: ServerResponse, status: number, body?: unknown): true {
  if (body === undefined) response.writeHead(status).end();
  else response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  return true;
}

/** A running server: where it listens, and how to stop it. */
export type McpListener = { url: string; stop: () => Promise<void> };

/**
 * Serves over HTTP on 127.0.0.1, on a port the OS picks, the tools `serverFor` names for a
 * request's `Authorization` header, as it is when the request comes; a request it names none for
 * gets 401. One that doesn't arrive whole within `requestMs` gets 408. Calls are answered one at a
 * time, in order, whichever connection they come on, so two writes never race.
 */
export async function serveMcp(
  serverFor: (authorization: string | undefined) => ToolServer | undefined,
  { requestMs = REQUEST_MS }: { requestMs?: number } = {},
): Promise<McpListener> {
  let queue: Promise<unknown> = Promise.resolve();
  // A request must arrive whole within `requestMs`, its headers too; an idle connection between
  // requests closes after KEEP_ALIVE_MS. A tool's own work, as factory:setup's, isn't bounded here.
  const limits = {
    requestTimeout: requestMs,
    headersTimeout: requestMs,
    keepAliveTimeout: Math.min(KEEP_ALIVE_MS, requestMs),
    connectionsCheckingInterval: Math.min(CHECK_MS, requestMs / 2),
  };
  const http = createServer(limits, (request, response) => {
    void (async () => {
      if (!serverFor(request.headers.authorization)) return send(response, 401);
      if (new URL(request.url ?? "/", "http://localhost").pathname !== MCP_PATH) return send(response, 404);
      // No stream of the server's own (GET), and no session to end (DELETE).
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        return send(response, 405);
      }
      const body = await bodyOf(request);
      if (body === undefined) return send(response, 413);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        return send(response, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      const batch = Array.isArray(parsed);
      const messages = (batch ? parsed : [parsed]) as Message[];
      const turn = queue.then(async () => {
        // A bearer refused while the request waited, as its task ended, gets nothing of the next's.
        const server = serverFor(request.headers.authorization);
        if (!server) return undefined;
        const answers = [];
        for (const message of messages) answers.push(await respond(server, message));
        return answers;
      });
      queue = turn.catch(() => undefined);
      const answered = await turn;
      if (!answered) return send(response, 401);
      const answers = answered.filter((a) => a !== undefined);
      // Notifications and responses alone get no body.
      if (!answers.length) return send(response, 202);
      return send(response, 200, batch ? answers : answers[0]);
    })().catch(() => {
      if (!response.headersSent) send(response, 500);
    });
  });
  await new Promise<void>((done, fail) => {
    http.once("error", fail);
    http.listen(0, "127.0.0.1", () => {
      done();
    });
  });
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}${MCP_PATH}`,
    stop: () =>
      new Promise((done) => {
        http.closeAllConnections();
        http.close(() => {
          done();
        });
      }),
  };
}
