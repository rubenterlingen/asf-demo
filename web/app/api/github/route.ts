// The App's webhook URL. All logic is in lib/receiver.ts: the answer goes out at once, and the
// routing goes on after it, for as long as the function's maxDuration (web/vercel.json) allows.
import { after } from "next/server";
import { receive } from "../../../../lib/receiver.ts";
import { config } from "../../../config.ts";

export async function POST(request: Request): Promise<Response> {
  const { response, routing } = await receive(request, config());
  if (routing) after(routing);
  return response;
}
