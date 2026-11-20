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
  const payload = toPayload(name, JSON.parse(body) as Webhook);
  if (!payload) return reply(200, `Ignored: ${name} isn't about a ticket or PR.`);

  const event = parseEvent(JSON.stringify(payload));
  const credentials = { apiUrl: config.apiUrl, clientId: config.clientId, privateKey: config.privateKey };
  const inTarget = await connectAsApp({ ...credentials, repo: event.subject.repo });
  try {
    const view = await inTarget.gh.readSubject(event.subject);
    const rejected = await rejection(event, view, inTarget.gh, inTarget.login);
    if (rejected) return reply(200, rejected);
    await acknowledge(event, view, inTarget.gh, inTarget.login);
  } finally {
    await inTarget.gh.revokeToken();
  }

  const inAsf = await connectAsApp({ ...credentials, repo: parseRepo(config.asfRepo) });
  try {
    await inAsf.gh.dispatch(config.asfRepo, "asf", payload);
  } finally {
    await inAsf.gh.revokeToken();
  }
  return reply(200, `Forwarded: ${name} ${event.action ?? ""} on ${describeSubject(event.subject)}.`);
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

const reply = (status: number, text: string) => new Response(text, { status });
