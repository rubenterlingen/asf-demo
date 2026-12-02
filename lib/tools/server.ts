// The run's factory tool server (Q200, Q226): the runner starts it once per run, in its own process
// and as its own OS user, never the agent's, on 127.0.0.1 at a port the OS picks. The agent's MCP
// config holds only its URL and the task's bearer (config.ts): the tokens the tools write with live
// in the runner's process alone. One tool list for the whole run; each task's own scope, tokens,
// rules and a random bearer of its own come in with `serve` at the task's start, and go at its end,
// when every request is refused until the next task. A plan beside the working task (Q272) is served
// beside it, with a bearer and scope of its own. The runner stops it as the run ends.
import { randomBytes } from "node:crypto";
import { connect, githubIssues, type FactoryRepo } from "../github.ts";
import { parseRepo } from "../subject.ts";
import type { TicketTracker } from "../tracker.ts";
import { connectTrackers } from "../trackers.ts";
import { authorized, serveMcp, type ToolServer } from "./mcp.ts";
import type { ToolScope } from "./scope.ts";
import { factoryTools, type Filing } from "./tools.ts";

/** Who the server serves: the task at work, and a plan beside it. */
export type Slot = "task" | "beside";

/** The run's tool server: where the agent reaches it, and the tasks it serves now. */
export type ToolHost = {
  url: string;
  /**
   * Serves `task`'s tools in `slot` (the task at work by default) from now on, to a bearer of its
   * own, fresh: what it returns. The slot's last bearer is refused at once, so an agent a task left
   * behind reaches nothing of the next's; with no task, as between tasks, every request with it is.
   */
  serve: (task: ToolServer | undefined, slot?: Slot) => string | undefined;
  stop: () => Promise<void>;
};

/** Starts the run's tool server, serving no task yet. */
export async function startToolServer(): Promise<ToolHost> {
  const served = new Map<Slot, { task: ToolServer; bearer: string }>();
  const listener = await serveMcp((authorization) => {
    for (const { task, bearer } of served.values()) if (authorized(authorization, bearer)) return task;
    return undefined;
  });
  return {
    url: listener.url,
    serve: (task, slot = "task") => {
      if (!task) {
        served.delete(slot);
        return undefined;
      }
      const bearer = randomBytes(32).toString("base64url");
      served.set(slot, { task, bearer });
      return bearer;
    },
    stop: listener.stop,
  };
}

/** The environment variables whose values are the run's secrets, which no write may hold. */
const SECRET_VARIABLES = [
  "FACTORY_APP_PRIVATE_KEY",
  "FACTORY_ACTIONS_TOKEN",
  "JIRA_API_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN",
];

/** The factory's own tracker as a task's tools hold it: it files tickets, and reads none. */
const filingOnly = (tracker: TicketTracker): Filing["tracker"] => ({
  create: (repo, ticket) => tracker.create(repo, ticket),
  reference: (ticket, from) => tracker.reference(ticket, from),
});

/**
 * One task's tools: `scope`, the git host with `token` (TOOLS_TOKEN's permissions on the target),
 * a retro's `factoryToken` for its factory tickets, Jira's credentials from `env`, and the run's
 * `secrets`, beside `env`'s and the tokens, which no write may hold.
 */
export function taskTools({
  scope,
  token,
  factoryToken,
  runs,
  secrets,
  env,
  prepareCheckout,
  onReply,
}: {
  scope: ToolScope;
  token: string;
  factoryToken?: string;
  /** Where the factory's runs' logs are: a plan reads them with read_run_log. */
  runs?: FactoryRepo;
  secrets: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Runs the target's factory:setup, once per job: what prepare_checkout says it did. */
  prepareCheckout?: () => Promise<string>;
  /** Told of each reply or review the task posted. */
  onReply?: () => void;
}): ToolServer {
  const gh = connect({ apiUrl: scope.apiUrl, token });
  return factoryTools({
    scope,
    gh,
    trackers: connectTrackers(gh, env),
    ...(runs ? { runs } : {}),
    ...(scope.factory && factoryToken
      ? {
          factory: {
            tracker: filingOnly(githubIssues(connect({ apiUrl: scope.apiUrl, token: factoryToken }))),
            repo: parseRepo(scope.factory),
          },
        }
      : {}),
    secrets: [
      token,
      factoryToken ?? "",
      ...secrets,
      ...SECRET_VARIABLES.map((name) => env[name] ?? ""),
    ].filter(Boolean),
    ...(prepareCheckout ? { prepareCheckout } : {}),
    ...(onReply ? { onReply } : {}),
  });
}
