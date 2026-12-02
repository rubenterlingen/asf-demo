// The webhook receiver, for Jira alone: Jira sends its admin webhook's deliveries to /api/jira
// (web/app/api/). It checks they come from Jira, answers, and then starts a run of the factory's
// workflow for each event, with it as the run's trigger: the run's routing step decides what it
// does from the ticket's state. GitHub's events reach the factory through each team repo's own workflow instead.
import { createHmac, timingSafeEqual } from "node:crypto";
import { connectAsApp } from "./github.ts";
import { jiraTriggers, type JiraWebhook } from "./jira-webhook.ts";
import { connectTrackers, repoOfJiraProject, trackerConfigOf } from "./trackers.ts";
import type { JiraConfig } from "./jira.ts";
import { describeSubject, parseRepo, repoPath, ticketQueue } from "./subject.ts";

/** The factory's workflow a Jira event starts: it takes the subject, the trigger and its queue as inputs. */
export const FACTORY_WORKFLOW = "factory.yml";

export type ReceiverConfig = {
  clientId: string;
  privateKey: string;
  /** Where the factory's workflow runs, as owner/name. */
  factoryRepo: string;
  /** The ref of asf-demo the runs start from. */
  ref: string;
  apiUrl: string;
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
    clientId: required("FACTORY_APP_CLIENT_ID", setting(env, "APP_CLIENT_ID")),
    privateKey: required("FACTORY_APP_PRIVATE_KEY", setting(env, "APP_PRIVATE_KEY")),
    factoryRepo: required("FACTORY_REPO", setting(env, "REPO")),
    ref: setting(env, "REF") ?? "main",
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    ...(env.JIRA_WEBHOOK_SECRET ? { jiraSecret: env.JIRA_WEBHOOK_SECRET } : {}),
    env,
  };
}

/** A delivery's answer, and the runs that start after it. */
export type Delivery = {
  response: Response;
  /** What the receiver did, as the line it logged; it never rejects. */
  routing?: Promise<string>;
};

/**
 * Handles one delivery of Jira's admin webhook: issue created and updated, and comment created
 * and updated. It is signed as GitHub's is, in `X-Hub-Signature`. A ticket of a Jira project that
 * the factory's config doesn't pair with a target repo (lib/trackers.ts) is ignored; each label
 * change, edit or comment of the rest starts a run, one after the other.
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
  const found = jiraTriggers(webhook);
  const name = webhook.webhookEvent ?? "";
  if (!found) return { response: reply(200, `Ignored: ${name} isn't about a ticket.`) };
  const repo = repoOfJiraProject(found.project, found.site);
  if (!repo)
    return {
      response: reply(200, `Ignored: The factory has no target repo for Jira project ${found.project}.`),
    };
  const what = `${name} on ${describeSubject({ repo, key: found.key })}`;
  if (!found.triggers.length)
    return { response: reply(200, `Ignored: ${what} changes nothing the factory reads.`) };
  const triggers = found.triggers.map((trigger) => ({ ...trigger, repo: repoPath(repo) }));
  return { response: reply(202, `Accepted: ${what}.`), routing: startRuns(triggers, what, config) };
}

/**
 * Starts a run of the factory's workflow for each trigger, one after the other, and logs what that
 * did in one line. A trigger by the service account is the factory's own: it starts nothing, as
 * the App's own events on GitHub start nothing.
 */
async function startRuns(
  triggers: (Record<string, unknown> & { repo: string; number: string; actor: string })[],
  what: string,
  config: ReceiverConfig,
): Promise<string> {
  const credentials = { apiUrl: config.apiUrl, clientId: config.clientId, privateKey: config.privateKey };
  let line: string;
  const factory = connectAsApp({ ...credentials, repo: parseRepo(config.factoryRepo) });
  try {
    const { gh } = await factory;
    const [first] = triggers;
    const subject = { repo: parseRepo(first?.repo ?? ""), key: first?.number ?? "" };
    const own = await connectTrackers(gh, config.env)
      .jira(trackerConfigOf(subject) as JiraConfig)
      .accountId();
    const lines: string[] = [];
    for (const trigger of triggers) {
      if (trigger.actor === own) {
        lines.push(`Ignored: the service account's own ${String(trigger.event)} on ${what}.`);
        continue;
      }
      await gh.startWorkflow(config.factoryRepo, FACTORY_WORKFLOW, config.ref, {
        repo: trigger.repo,
        number: trigger.number,
        trigger: JSON.stringify(trigger),
        // A Jira ticket's queue, here in the factory's repo: its PR's runs wait in the team repo's, a
        // queue of their own until #124.
        queue: ticketQueue(trigger.number),
      });
      lines.push(`Started a run for ${String(trigger.event)} ${String(trigger.action)} on ${what}.`);
    }
    line = lines.join("\n");
  } catch (error) {
    line = `Failed: ${what}: ${String(error)}`;
  } finally {
    await factory.then(({ gh }) => gh.revokeToken()).catch(() => undefined);
  }
  console.log(line);
  return line;
}

/** Whether `header` is the HMAC-SHA256 of the raw body, compared in constant time. */
function signatureMatches(body: string, header: string | null, secret: string): boolean {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const reply = (status: number, text: string) => new Response(text, { status });
