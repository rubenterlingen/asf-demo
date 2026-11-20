// The App's webhook URL. All logic is in lib/receiver.ts.
import { configFromEnv, receive } from "../../../../lib/receiver.ts";

export function POST(request: Request): Promise<Response> {
  return receive(request, configFromEnv());
}
