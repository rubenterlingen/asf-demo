// The webhook receiver: GitHub sends the App's events to /api/github, and Jira its admin
// webhook's to /api/jira (web/app/api/). It checks they come from GitHub or Jira, answers, and then routes
// the events in process: the routing goes on after the answer. Beside it, the asf function of the
// runs on the sandbox route: their tools at /api/asf/mcp, and their end at /api/asf/end.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Effort } from "./agent-kind.ts";
import type { Result } from "./base.ts";
import { parseEvent, type Event } from "./event.ts";
import { connect, connectAsApp } from "./github.ts";
import { passOf } from "./pass.ts";
import {
  activeRun,
  finishRun,
  sandboxRoute,
  storeOf,
  type SandboxConfig,
  type SandboxDeps,
} from "./sandbox-route.ts";
import type { Sandboxes } from "./sandbox.ts";
import { TOOLS_TOKEN } from "./tools/scope.ts";
import { serveMcpHttp } from "./tools/http.ts";
import { asfTools } from "./tools/tools.ts";
import { jiraEvents, type JiraWebhook } from "./jira-webhook.ts";
import { connectTrackers, repoOfJiraProject, trackerConfigOf } from "./trackers.ts";
import { LockTimeout, redisFromEnv, withLock, type Redis } from "./lock.ts";
import { routeEvent, type RouterContext } from "./router.ts";
import { describeSubject, parseRepo, repoPath, type TargetRepo } from "./subject.ts";

export type ReceiverConfig = {
  /** The App's webhook secret. */
  secret: string;
  clientId: string;
  privateKey: string;
  /** Where the task workflows run, as owner/name. */
  asfRepo: string;
  /** The ref of asf-demo the task workflows run from. */
  ref: string;
  apiUrl: string;
  /** Where the subjects' locks are. */
  redis: Redis;
  /** Jira's webhook secret; without it, /api/jira refuses every delivery. */
  jiraSecret?: string;
  /** Where Jira's credentials are (lib/jira.ts jiraCredentialsFromEnv). */
  env?: NodeJS.ProcessEnv;
  /** Where the git host's web pages are, as in GITHUB_SERVER_URL. */
  serverUrl?: string;
  /** The sandbox route's; without it, a task on that route can't start. */
  sandbox?: SandboxConfig;
};

const isEffort = (level: string | undefined): level is Effort =>
  level === "low" || level === "medium" || level === "high";

/**
 * The sandbox route's config, when the environment has it all: the pass's key (ASF_PASS_KEY),
 * Copilot's token (COPILOT_GITHUB_TOKEN), the asf function's host (ASF_HOST, else the production
 * domain Vercel names in VERCEL_PROJECT_PRODUCTION_URL) and `sandboxes`, which web/ passes in.
 */
function sandboxFromEnv(env: NodeJS.ProcessEnv, sandboxes?: Sandboxes): SandboxConfig | undefined {
  const host = env.ASF_HOST ?? env.VERCEL_PROJECT_PRODUCTION_URL;
  const passKey = env.ASF_PASS_KEY;
  const copilotToken = env.COPILOT_GITHUB_TOKEN;
  if (!sandboxes || !host || !passKey || !copilotToken) return undefined;
  return {
    sandboxes,
    passKey,
    host,
    copilotToken,
    model: env.ASF_COPILOT_MODEL?.trim() ? env.ASF_COPILOT_MODEL : "auto",
    effort: isEffort(env.ASF_EFFORT) ? env.ASF_EFFORT : "medium",
  };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env, sandboxes?: Sandboxes): ReceiverConfig {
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
    ref: env.ASF_REF ?? "main",
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    redis: redisFromEnv(env),
    ...(env.JIRA_WEBHOOK_SECRET ? { jiraSecret: env.JIRA_WEBHOOK_SECRET } : {}),
    env,
    ...(env.GITHUB_SERVER_URL ? { serverUrl: env.GITHUB_SERVER_URL } : {}),
    ...(() => {
      const sandbox = sandboxFromEnv(env, sandboxes);
      return sandbox ? { sandbox } : {};
    })(),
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
 * ASF's config doesn't pair with a target repo (lib/trackers.ts) is ignored; each label change,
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
    return { response: reply(200, `Ignored: ASF has no target repo for Jira project ${found.project}.`) };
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
  const connection = connectRouter(config, event.subject.repo, installationId, timer);
  let line: string;
  try {
    const { router, trackers } = await connection.router;
    const lines: string[] = [];
    for (const each of events) {
      const tracker = trackerConfigOf(each.subject);
      const own = tracker.kind === "jira" && each.actor === (await trackers.jira(tracker).accountId());
      const routed = own ? { ...each, actor: router.appLogin } : each;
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
    await timer.time("revoke", connection.revoke);
  }
  console.log(`${line} ${timer.total()}`);
  return line;
}

/** The sandbox route's dependencies, from the receiver's config. */
function sandboxDeps(config: ReceiverConfig, sandbox: SandboxConfig): SandboxDeps {
  return {
    ...sandbox,
    redis: config.redis,
    apiUrl: config.apiUrl,
    serverUrl: config.serverUrl ?? "https://github.com",
    mint: async (repo, permissions) =>
      (
        await connectAsApp({
          apiUrl: config.apiUrl,
          clientId: config.clientId,
          privateKey: config.privateKey,
          repo,
          permissions,
        })
      ).token,
  };
}

/**
 * The router for events on `repo`, as the App: its token for the target, and asf-demo's, both at
 * once, as an ignored event pays for minting and revoking asf-demo's too. `revoke` revokes both.
 */
function connectRouter(
  config: ReceiverConfig,
  repo: TargetRepo,
  installationId?: number,
  timer = stopwatch(),
) {
  const credentials = { apiUrl: config.apiUrl, clientId: config.clientId, privateKey: config.privateKey };
  const inTarget = timer.time("connect", () => connectAsApp({ ...credentials, repo, installationId }));
  const inAsf = timer.time("connect-asf", () =>
    connectAsApp({ ...credentials, repo: parseRepo(config.asfRepo) }),
  );
  const router = Promise.all([inTarget, inAsf]).then(([target, asf]) => {
    const trackers = connectTrackers(target.gh, config.env);
    const context: RouterContext = {
      target: target.gh,
      trackers,
      asf: { gh: asf.gh, repo: config.asfRepo, redis: config.redis },
      ref: config.ref,
      appLogin: target.login,
      ...(config.sandbox ? { sandbox: sandboxRoute(sandboxDeps(config, config.sandbox)) } : {}),
    };
    return { router: context, trackers };
  });
  router.catch(() => undefined);
  const revoke = () =>
    Promise.allSettled([inTarget, inAsf].map(async (connection) => (await connection).gh.revokeToken()));
  return { router, revoke };
}

/** The environment variables whose values the asf function holds: no write may carry one. */
const FUNCTION_SECRETS = [
  "ASF_PASS_KEY",
  "ASF_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "JIRA_API_TOKEN",
  "JIRA_WEBHOOK_SECRET",
  "KV_REST_API_TOKEN",
  "COPILOT_GITHUB_TOKEN",
];

const functionSecrets = (config: ReceiverConfig): string[] =>
  FUNCTION_SECRETS.map((name) => config.env?.[name] ?? "").filter(Boolean);

/**
 * The asf function's tools, for the agent of a run on the sandbox route: MCP over HTTP, scoped by
 * the run's pass alone. The pass names the run; the run's record, which its launch wrote, holds the
 * rest of its scope, and it must agree with the pass. A call gets a token of its own, which the
 * function revokes once the call is answered.
 */
export async function receiveTools(request: Request, config: ReceiverConfig): Promise<Response> {
  const { sandbox } = config;
  if (!sandbox) return reply(503, "Refused: the sandbox route isn't set up here.");
  const pass = passOf(request, sandbox.passKey);
  if (typeof pass === "string") return reply(401, `Refused: ${pass}.`);
  const record = await activeRun(config.redis, pass);
  if (typeof record === "string") return reply(401, `Refused: ${record}.`);
  if (!record.scope) return reply(401, `Refused: run ${pass.run} hasn't begun.`);
  const scope = { ...record.scope, allowed: pass.tools };
  const { subject } = record;
  const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
  let minted: string | undefined;
  try {
    return await serveMcpHttp(request, async (calls) => {
      if (calls) minted = await sandboxDeps(config, sandbox).mint(subject.repo, TOOLS_TOKEN);
      // Without a call, nothing reaches the git host: tools/list needs no token.
      const gh = connect({ apiUrl: config.apiUrl, token: minted ?? "" });
      const server = asfTools({
        scope,
        gh,
        trackers: connectTrackers(gh, config.env),
        secrets: [minted ?? "", token, ...functionSecrets(config)].filter(Boolean),
        store: storeOf(config.redis, record),
      });
      // A run's writes go one at a time, as over stdio: the journal's checks see each other's.
      return {
        ...server,
        call: (name, args) => withLock(config.redis, `asf-tools-${pass.run}`, () => server.call(name, args)),
      };
    });
  } finally {
    if (minted)
      await connect({ apiUrl: config.apiUrl, token: minted })
        .revokeToken()
        .catch(() => undefined);
  }
}

const RESULTS: readonly Result[] = ["success", "failed", "timeout", "cancelled"];

/**
 * The end of a run on the sandbox route, which its wrapper in the VM posts once its agent has
 * ended, with the run's pass. It answers at once, and ends the run after, as routing does. A pass
 * whose run isn't the one the body names is an earlier run's wrapper, on a sandbox whose firewall
 * already holds a newer run's pass: it is ignored.
 */
export async function receiveEnd(request: Request, config: ReceiverConfig): Promise<Delivery> {
  const { sandbox } = config;
  if (!sandbox) return { response: reply(503, "Refused: the sandbox route isn't set up here.") };
  const pass = passOf(request, sandbox.passKey);
  if (typeof pass === "string") return { response: reply(401, `Refused: ${pass}.`) };
  const record = await activeRun(config.redis, pass);
  if (typeof record === "string") return { response: reply(401, `Refused: ${record}.`) };
  const body = JSON.parse(await request.text()) as {
    run?: string;
    result?: string;
    exitCode?: number;
    output?: string;
  };
  if (body.run !== pass.run)
    return { response: reply(409, `Ignored: the pass is ${pass.run}'s, not ${String(body.run)}'s.`) };
  const result = RESULTS.find((r) => r === body.result) ?? "failed";
  const ending = {
    result,
    ...(typeof body.exitCode === "number" ? { exitCode: body.exitCode } : {}),
    ...(typeof body.output === "string" ? { output: body.output } : {}),
  };
  const connection = connectRouter(config, parseRepo(pass.target));
  const ended = (async () => {
    let line: string;
    try {
      const { router } = await connection.router;
      line = await finishRun(
        sandboxDeps(config, sandbox),
        router,
        record.id,
        ending,
        functionSecrets(config),
      );
    } catch (error) {
      line = `Failed: the end of ${pass.run}: ${String(error)}`;
    } finally {
      await connection.revoke();
    }
    console.log(line);
    return line;
  })();
  return { response: reply(202, `Accepted: the end of ${pass.run}.`), routing: ended };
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
