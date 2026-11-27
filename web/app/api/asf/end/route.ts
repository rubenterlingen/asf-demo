// The end of a run on the sandbox route, which the run's wrapper in the VM posts once its agent
// has ended. All logic is in lib/receiver.ts receiveEnd: the answer goes out at once, and the end,
// with its retry and pending input, goes on after it, as routing does.
import { after } from "next/server";
import { receiveEnd } from "../../../../../lib/receiver.ts";
import { config } from "../../../../config.ts";

export async function POST(request: Request): Promise<Response> {
  const { response, routing } = await receiveEnd(request, config());
  if (routing) after(routing);
  else console.log(`End ${String(response.status)}: ${await response.clone().text()}`);
  return response;
}
