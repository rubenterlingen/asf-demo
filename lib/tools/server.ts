// The ASF tool server, as the agent's CLI starts it over stdio for one run:
// node lib/tools/server.ts <scope file>. Its credentials come in its environment: ASF_TOOLS_TOKEN,
// a token for the target repo with Issues and Pull requests write alone, never Contents write;
// ASF_TOOLS_FACTORY_TOKEN, for a retro's factory tickets; Jira's, as lib/jira.ts reads them; and
// ASF_TOOLS_SECRETS, a JSON list of the run's other secret values, which no write may hold.
import { connect, githubIssues } from "../github.ts";
import { parseRepo } from "../subject.ts";
import { connectTrackers } from "../trackers.ts";
import { serveMcp } from "./mcp.ts";
import { readScope } from "./scope.ts";
import { fileStore } from "./store.ts";
import { asfTools, type Filing } from "./tools.ts";
import type { TicketTracker } from "../tracker.ts";

/** The environment variables whose values are the run's secrets, wherever the server finds them. */
const SECRET_VARIABLES = [
  "ASF_TOOLS_TOKEN",
  "ASF_TOOLS_FACTORY_TOKEN",
  "JIRA_API_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN",
];

/** ASF's own tracker as a run's server holds it: it files tickets, and reads none. */
const filingOnly = (tracker: TicketTracker): Filing["tracker"] => ({
  create: (repo, ticket) => tracker.create(repo, ticket),
  reference: (ticket, from) => tracker.reference(ticket, from),
});

const [scopeFile] = process.argv.slice(2);
if (!scopeFile) throw new Error("Usage: node lib/tools/server.ts <scope file>");
const scope = readScope(scopeFile);
const token = process.env.ASF_TOOLS_TOKEN;
if (!token) throw new Error("ASF_TOOLS_TOKEN is not set.");
const gh = connect({ apiUrl: scope.apiUrl, token });
const factoryToken = process.env.ASF_TOOLS_FACTORY_TOKEN;
const secrets = [
  ...(JSON.parse(process.env.ASF_TOOLS_SECRETS ?? "[]") as string[]),
  ...SECRET_VARIABLES.map((name) => process.env[name] ?? ""),
].filter(Boolean);

await serveMcp(
  asfTools({
    scope,
    gh,
    trackers: connectTrackers(gh, process.env),
    ...(scope.factory && factoryToken
      ? {
          factory: {
            tracker: filingOnly(githubIssues(connect({ apiUrl: scope.apiUrl, token: factoryToken }))),
            repo: parseRepo(scope.factory),
          },
        }
      : {}),
    secrets,
    store: fileStore(scope),
  }),
  process.stdin,
  process.stdout,
);
