// MCP over HTTP, as the spec's Streamable HTTP transport has it, without its stream: each POST
// carries one JSON-RPC message, or a batch, and gets its answer as JSON in the response; a POST of
// notifications alone gets 202. The server keeps no session, and offers no GET stream (405).
import { respond, type ToolServer } from "./mcp.ts";

/**
 * Answers one request with `open`'s server. `open` hears whether the request calls a tool, so a
 * server that needs credentials only for a call can do without them for the rest.
 */
export async function serveMcpHttp(
  request: Request,
  open: (calls: boolean) => Promise<ToolServer>,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 },
    );
  }
  const messages = Array.isArray(parsed) ? (parsed as unknown[]) : [parsed];
  const calls = messages.some((m) => (m as { method?: unknown } | null)?.method === "tools/call");
  const server = await open(calls);
  const answers = [];
  // One after the other, in order, as over stdio, so two writes of a batch never race.
  for (const message of messages) {
    const answer = await respond(server, JSON.stringify(message));
    if (answer) answers.push(answer);
  }
  if (!answers.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(parsed) ? answers : answers[0]);
}
