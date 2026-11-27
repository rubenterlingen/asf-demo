// The asf function's tools, as MCP over HTTP, for the agents on the sandbox route. All logic is in
// lib/receiver.ts receiveTools: the run's pass, which the sandbox's firewall adds, is its scope.
import { receiveTools } from "../../../../../lib/receiver.ts";
import { config } from "../../../../config.ts";

export function POST(request: Request): Promise<Response> {
  return receiveTools(request, config());
}

export function GET(request: Request): Promise<Response> {
  return receiveTools(request, config());
}
