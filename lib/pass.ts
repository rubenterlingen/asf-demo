// The pass: what the router signs for one run on the sandbox route, and the asf function takes
// the run's scope from. It names the run's target, subject, task, run tag and tools, and expires
// with the run. It is a capability, not a secret: it works only for its own run, so the sandbox
// adapter may bring it into the VM, or, on Vercel, have the firewall add it to the VM's requests.
import { createHmac, timingSafeEqual } from "node:crypto";

export type Pass = {
  /** The target repo, owner/name. */
  target: string;
  /** The subject's key in it. */
  subject: string;
  task: string;
  /** The run's name, as its replies' tags carry it. */
  run: string;
  /** The ASF tools the run's agent may call. */
  tools: string[];
  /** When it expires, in ms since the epoch. */
  expires: number;
};

const encode = (text: string) => Buffer.from(text).toString("base64url");
const sign = (key: string, payload: string) => createHmac("sha256", key).update(payload).digest("base64url");

/** The pass as a bearer token: its claims and their HMAC-SHA256 under `key`. */
export const signPass = (key: string, pass: Pass): string => {
  const payload = encode(JSON.stringify(pass));
  return `${payload}.${sign(key, payload)}`;
};

/**
 * The pass a token carries, when `key` signed it and it hasn't expired by `now`; else why not, in
 * words that hold no secret.
 */
export function verifyPass(key: string, token: string, now = Date.now()): Pass | string {
  const [payload = "", signature = "", ...rest] = token.split(".");
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(signature);
  if (rest.length || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return "the pass's signature doesn't match";
  }
  const pass = JSON.parse(Buffer.from(payload, "base64url").toString()) as Pass;
  return pass.expires > now ? pass : "the pass has expired";
}

/** The pass a request carries as `Authorization: Bearer <pass>`, verified; else why not. */
export function passOf(request: Request, key: string): Pass | string {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  return token === undefined ? "the request carries no pass" : verifyPass(key, token);
}
