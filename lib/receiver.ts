// The webhook receiver: GitHub sends the App's events to /api/github, and Jira its admin
// webhook's to /api/jira (web/app/api/). It checks they come from GitHub or Jira, answers, and then routes
// the events in process: the routing goes on after the answer.
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseEvent, type Event } from "./event.ts";
import { connectAsApp } from "./github.ts";
import { jiraEvents, type JiraWebhook } from "./jira-webhook.ts";
import { connectTrackers, repoOfJiraProject, trackerConfigOf } from "./trackers.ts";
import { LockTimeout, redisFromEnv, type Redis } from "./lock.ts";
import { routeEvent } from "./router.ts";
import { describeSubject, parseRepo, repoPath } from "./subject.ts";

export type ReceiverConfig = {
  /** The App's webhook secret. */
  secret: string;
  clientId: string;
  privateKey: string;
  /** Where the task workflows run, as owner/name. */
  factoryRepo: string;
  /** The ref of asf-demo the task workflows run from. */
  ref: string;
  apiUrl: string;
  /** Where the subjects' locks are. */
  redis: Redis;
  /** Jira's webhook secret; without it, /api/jira refuses every delivery. */
  jiraSecret?: string;
  /** Where Jira's credentials are (lib/jira.ts jiraCredentialsFromEnv). */
  env?: NodeJS.ProcessEnv;
};

/**
 * A setting `FACTORY_<name>` from `env`, or by its old name `ASF_<name>` when that's unset, so a
 * project set up before the rename keeps working; undefined when neither is set.
 */
function setting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const set = (value: string | undefined) => (value === "" ? undefined : value);
  return set(env[`FACTORY_${name}`]) ?? set(env[`ASF_${name}`]);
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ReceiverConfig {
  const required = (name: string, value = env[name]): string => {
    if (!value) throw new Error(`${name} is not set.`);
    return value;
  };
  return {
    secret: required("GITHUB_WEBHOOK_SECRET"),
    clientId: required("FACTORY_APP_CLIENT_ID", setting(env, "APP_CLIENT_ID")),
    privateKey: required("FACTORY_APP_PRIVATE_KEY", setting(env, "APP_PRIVATE_KEY")),
    factoryRepo: required("FACTORY_REPO", setting(env, "REPO")),
    ref: setting(env, "REF") ?? "main",
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    redis: redisFromEnv(env),
    ...(env.JIRA_WEBHOOK_SECRET ? { jiraSecret: env.JIRA_WEBHOOK_SECRET } : {}),
    env,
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

/** A delivery's answer, and the routing that goes on after it. */
export type Delivery = {
  response: Response;
  /** What the router did, as the line it logged; it never rejects. */
  routing?: Promise<string>;
};

/** How long the receiver waits before trying a failed route again: once. */
export const ROUTE_RETRY_DELAYS_MS = [1000];

/**
 * Handles one delivery. GitHub needs an answer within 10 seconds, and an event can wait up to a
 * minute for its subject's lock, so the answer only says the event was accepted.
 *
 * The routing after it fits web/vercel.json's maxDuration of 300 s, Fluid compute's most. An
 * event waits for its lock once, at most 60 s: a route that fails is tried again, but not one
 * that waited for the lock in vain. A route takes about ten calls one after the other, each cut
 * off at 10 s, and finding a run GitHub didn't name takes up to 8 s more; a route is a few
 * seconds when GitHub answers, so two of them, the wait and the connects fit with room to spare.
 * The line logged as routing begins shows the event in the log even if the function is cut off.
 */
export async function receive(request: Request, config: ReceiverConfig): Promise<Delivery> {
  const body = await request.text();
  if (!signatureMatches(body, request.headers.get("x-hub-signature-256"), config.secret)) {
    return { response: reply(401, "Refused: the signature doesn't match.") };
  }
  const name = request.headers.get("x-github-event") ?? "";
  const webhook = JSON.parse(body) as Webhook;
  const payload = toPayload(name, webhook);
  if (!payload) return { response: reply(200, `Ignored: ${name} isn't about a ticket or PR.`) };

  const event = parseEvent(JSON.stringify(payload));
  const what = `${name} ${event.action ?? ""} on ${describeSubject(event.subject)}`;
  return {
    response: reply(202, `Accepted: ${what}.`),
    routing: routeDelivery([event], what, webhook.installation?.id, config),
  };
}

/**
 * Handles one delivery of Jira's admin webhook: issue created and updated, and comment created
 * and updated. It is signed as GitHub's is, in `X-Hub-Signature`. A ticket of a Jira project that
 * The factory's config doesn't pair with a target repo (lib/trackers.ts) is ignored; each label change,
 * edit or comment of the rest is an event for the router, routed in turn.
 */
export async function receiveJira(request: Request, config: ReceiverConfig): Promise<Delivery> {
  const body = await request.text();
  // Each refusal names its reason, never a secret: the answer is how a setup is checked from outside.
  if (!config.jiraSecret)
    return {
      response: reply(401, "Refused: the receiver has no Jira webhook secret (JIRA_WEBHOOK_SECRET)."),
    };
  const signature = request.headers.get("x-hub-signature");
  if (!signature) return { response: reply(401, "Refused: no X-Hub-Signature header.") };
  if (!signatureMatches(body, signature, config.jiraSecret)) {
    return { response: reply(401, "Refused: the signature doesn't match.") };
  }
  const webhook = JSON.parse(body) as JiraWebhook;
  const found = jiraEvents(webhook);
  const name = webhook.webhookEvent ?? "";
  if (!found) return { response: reply(200, `Ignored: ${name} isn't about a ticket.`) };
  const repo = repoOfJiraProject(found.project, found.site);
  if (!repo)
    return {
      response: reply(200, `Ignored: The factory has no target repo for Jira project ${found.project}.`),
    };
  const events = found.events.map((event) => parseEvent(JSON.stringify({ ...event, repo: repoPath(repo) })));
  const what = `${name} on ${describeSubject({ repo, key: found.key })}`;
  if (!events.length) return { response: reply(200, `Ignored: ${what} changes nothing the factory reads.`) };
  return {
    response: reply(202, `Accepted: ${what}.`),
    routing: routeDelivery(events, what, undefined, config),
  };
}

/**
 * Routes the events, one after the other, each under its subject's lock, and logs what that did in
 * one line, with its timings. A Jira event by the service account is the factory's own: it is
 * routed as the App's.
 */
async function routeDelivery(
  events: Event[],
  what: string,
  installationId: number | undefined,
  config: ReceiverConfig,
): Promise<string> {
  const [event] = events;
  if (!event) return "";
  const timer = stopwatch();
  const credentials = { apiUrl: config.apiUrl, clientId: config.clientId, privateKey: config.privateKey };
  // Both tokens at once: an ignored event pays for minting and revoking asf-demo's.
  const inTarget = timer.time("connect", () =>
    connectAsApp({ ...credentials, repo: event.subject.repo, installationId }),
  );
  const inFactory = timer.time("connect-factory", () =>
    connectAsApp({ ...credentials, repo: parseRepo(config.factoryRepo) }),
  );
  let line: string;
  try {
    const [target, factory] = await Promise.all([inTarget, inFactory]);
    const trackers = connectTrackers(target.gh, config.env);
    const router = {
      target: target.gh,
      trackers,
      factory: { gh: factory.gh, repo: config.factoryRepo },
      ref: config.ref,
      appLogin: target.login,
    };
    const lines: string[] = [];
    for (const each of events) {
      const tracker = trackerConfigOf(each.subject);
      const own = tracker.kind === "jira" && each.actor === (await trackers.jira(tracker).accountId());
      const routed = own ? { ...each, actor: target.login } : each;
      lines.push(
        (await timer.time("route", () => routeEvent(routed, router, config.redis, ROUTE_RETRY_DELAYS_MS)))
          .line,
      );
    }
    line = lines.join("\n");
  } catch (error) {
    line =
      error instanceof LockTimeout
        ? `Dropped: ${what}, as ${error.message}.`
        : `Failed: ${what}: ${String(error)}`;
  } finally {
    await timer.time("revoke", () =>
      Promise.allSettled(
        [inTarget, inFactory].map(async (connection) => (await connection).gh.revokeToken()),
      ),
    );
  }
  console.log(`${line} ${timer.total()}`);
  return line;
}

/** How long each step of a delivery took, in Server-Timing's format, for the log on Vercel. */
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

/** The router's event for a delivery; null when it has no subject. */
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
