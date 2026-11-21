// The webhook receiver: GitHub sends the App's events here. It checks they come from GitHub, puts
// 👀 on what the factory takes on, and passes those events to the router as a repository_dispatch.
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseEvent } from "./event.ts";
import { connectAsApp } from "./github.ts";
import { acknowledge, rejection } from "./router.ts";
import { describeSubject, parseRepo } from "./subject.ts";

export type ReceiverConfig = {
  /** The App's webhook secret. */
  secret: string;
  clientId: string;
  privateKey: string;
  /** Where the router runs, as owner/name. */
  asfRepo: string;
  apiUrl: string;
};

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ReceiverConfig {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value;
  };
  return {
    secret: required("GITHUB_WEBHOOK_SECRET"),
    clientId: required("ASF_APP_CLIENT_ID"),
    privateKey: required("ASF_APP_PRIVATE_KEY"),
    asfRepo: required("ASF_REPO"),
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
  };
}

/** The part of a webhook payload the router's event is made from. */
type Webhook = {
  action?: string;
  repository?: { full_name: string };
  issue?: { number: number; pull_request?: unknown };
  pull_request?: { number: number };
  sender?: { login: string };
  label?: { name: string };
  comment?: { id: number };
  review?: { id: number };
  installation?: { id: number };
};

const SUBJECT_EVENTS = new Set([
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
]);

/** Handles one delivery. GitHub needs an answer within 10 seconds. */
export async function receive(request: Request, config: ReceiverConfig): Promise<Response> {
  const body = await request.text();
  if (!signatureMatches(body, request.headers.get("x-hub-signature-256"), config.secret)) {
    return reply(401, "Refused: the signature doesn't match.");
  }
  const name = request.headers.get("x-github-event") ?? "";
  const webhook = JSON.parse(body) as Webhook;
  const payload = toPayload(name, webhook);
  if (!payload) return reply(200, `Ignored: ${name} isn't about a ticket or PR.`);

  const event = parseEvent(JSON.stringify(payload));
  const timer = stopwatch();
  const credentials = { apiUrl: config.apiUrl, clientId: config.clientId, privateKey: config.privateKey };
  // asf-demo's token is made alongside the checks, so the dispatch needn't wait for it after 👀.
  // An ignored event pays for minting and revoking it: one call each, off the 👀 path.
  const inAsf = timer.time("connect-asf", () =>
    connectAsApp({ ...credentials, repo: parseRepo(config.asfRepo) }),
  );
  // Its failure surfaces in the dispatch; an ignored event never awaits it, except to revoke.
  inAsf.catch(() => undefined);
  const inTarget = timer.time("connect", () =>
    connectAsApp({ ...credentials, repo: event.subject.repo, installationId: webhook.installation?.id }),
  );

  let text = `Failed: ${name} ${event.action ?? ""} on ${describeSubject(event.subject)}.`;
  try {
    const { gh, login } = await inTarget;
    const view = await timer.time("read", () => gh.readSubject(event.subject));
    const rejected = await timer.time("check", () => rejection(event, view, gh, login));
    if (rejected) {
      text = rejected;
    } else {
      const [eyes, dispatch] = await Promise.allSettled([
        timer.time("eyes", () => acknowledge(event, view, gh, login)),
        timer.time("dispatch", async () => (await inAsf).gh.dispatch(config.asfRepo, "asf", payload)),
      ]);
      if (dispatch.status === "rejected") throw dispatch.reason;
      // Once the dispatch is out, the delivery succeeded: failing it would let a redelivery start a
      // second run. A missing 👀 only shows in the log.
      text = `Forwarded: ${name} ${event.action ?? ""} on ${describeSubject(event.subject)}.`;
      if (eyes.status === "rejected") text += ` 👀 failed: ${String(eyes.reason)}`;
    }
  } finally {
    await timer.time("revoke", () =>
      Promise.allSettled([inTarget, inAsf].map(async (connection) => (await connection).gh.revokeToken())),
    );
    // In finally, so a failed delivery's timings reach the log too.
    console.log(`${text} ${timer.total()}`);
  }
  return reply(200, text, { "server-timing": timer.total() });
}

/** How long each step of a delivery took, as a Server-Timing header: also in the log, for Vercel. */
function stopwatch() {
  const started = performance.now();
  const steps: string[] = [];
  const entry = (name: string, since: number) =>
    `${name};dur=${String(Math.round(performance.now() - since))}`;
  return {
    async time<T>(name: string, work: () => Promise<T>): Promise<T> {
      const start = performance.now();
      try {
        return await work();
      } finally {
        steps.push(entry(name, start));
      }
    },
    total: () => [...steps, entry("total", started)].join(", "),
  };
}

/** Whether `header` is GitHub's HMAC-SHA256 of the raw body, compared in constant time. */
function signatureMatches(body: string, header: string | null, secret: string): boolean {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The router's event for a delivery, as the forwarder in a target repo makes it; null when it has no subject. */
function toPayload(name: string, webhook: Webhook): Record<string, unknown> | null {
  const number = webhook.issue?.number ?? webhook.pull_request?.number;
  if (!SUBJECT_EVENTS.has(name) || number === undefined || !webhook.repository) return null;
  return {
    repo: webhook.repository.full_name,
    number,
    kind: webhook.pull_request || webhook.issue?.pull_request ? "pr" : "ticket",
    event: name,
    action: webhook.action ?? null,
    actor: webhook.sender?.login ?? "",
    label: webhook.label?.name ?? null,
    comment_id: webhook.comment?.id ?? null,
    review_id: webhook.review?.id ?? null,
  };
}

const reply = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(text, { status, headers });
