// Jira's admin webhook URL. All logic is in lib/receiver.ts: the answer goes out at once, and the
// routing goes on after it, for as long as the function's maxDuration (web/vercel.json) allows.
import { after } from "next/server";
import { receiveJira } from "../../../../lib/receiver.ts";
import { config } from "../../../config.ts";

export async function POST(request: Request): Promise<Response> {
  const { response, routing } = await receiveJira(request, config());
  if (routing) after(routing);
  // A delivery that isn't routed logs its answer, so a refused or ignored one shows in the log.
  else console.log(`Jira ${String(response.status)}: ${await response.clone().text()}`);
  return response;
}
