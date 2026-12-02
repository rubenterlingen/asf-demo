// After the install: the run's tasks, one after the other (lib/runner.ts), each through Sandcastle
// in the target checkout.
import { writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { useAgentGit } from "../lib/agent-user.ts";
import { connectTrackers } from "../lib/trackers.ts";
import { planHome } from "../lib/beside.ts";
import { runTasks } from "../lib/runner.ts";
import { runName } from "../lib/state.ts";
import {
  agentHome,
  agentUser as agentUserOf,
  apiUrl,
  actionsHost,
  connectFromEnv,
  connectRuns,
  FACTORY_ROOT,
  listenMinutes,
  mask,
  mintToken,
  ownRepo,
  planUser as planUserOf,
  pollMs,
  readAgent,
  readRun,
  required,
  stepFiles,
} from "../lib/env.ts";

const run = readRun();
const files = stepFiles();
// The end tells a run whose tasks ran from one stopped before them (lib/run-end.ts endRun).
writeFileSync(files.ranTasks, "");

// A cancelled job sends SIGINT, then SIGTERM: the task at work stops, and the run records why it
// ended before the grace period runs out. The cancel is on record at once, with its time, for the
// end, even when the run can't write its end in time (M3); the time tells the job's timeout (F5).
const GRACE_MS = 5000;
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    writeFileSync(files.cancelled, `${signal} ${String(Date.now())}`);
    controller.abort(new Error(`Received ${signal}`));
    setTimeout(() => process.exit(1), GRACE_MS).unref();
  });
}

/** The secrets End holds beside the App's token, which no commit it pushes may hold. */
const secrets = ["FACTORY_APP_PRIVATE_KEY", "FACTORY_ACTIONS_TOKEN", "JIRA_API_TOKEN"].map(
  (name) => process.env[name] ?? "",
);

const connect = async () => {
  const { gh, token, login } = await connectFromEnv(run);
  mask(token);
  return { gh, token, login, trackers: connectTrackers(gh) };
};
const first = await connect();
const agentUser = agentUserOf();
const planUser = planUserOf();
// What a target's factory:setup gets, before the line below.
const env = { ...process.env };
// No git runs as the runner in the agent's checkout: Sandcastle's own git there runs as the agent,
// and in the folder of a plan beside a working task as that plan's own user.
await mkdir(files.plan, { recursive: true });
if (agentUser)
  await useAgentGit(
    agentUser,
    agentHome(),
    { shim: join(files.temp, "factory-git-shim"), globalConfig: join(files.agent, "factory-host-gitconfig") },
    planUser
      ? {
          user: planUser,
          home: planHome(files),
          dir: files.plan,
          globalConfig: join(files.plan, "factory-host-gitconfig"),
        }
      : undefined,
  );
const end = await runTasks({
  run,
  gh: first.gh,
  trackers: first.trackers,
  appLogin: first.login,
  stateFile: files.stateFile,
  markWriter: runName(run),
  files,
  runs: connectRuns(),
  own: ownRepo(),
  agent: readAgent(),
  apiUrl: apiUrl(),
  serverUrl: required("GITHUB_SERVER_URL"),
  factoryRoot: FACTORY_ROOT,
  home: agentHome(),
  mint: async (repo, permissions) => {
    const token = await mintToken(repo, permissions);
    mask(token);
    return token;
  },
  connect,
  secrets: secrets.filter(Boolean),
  env,
  signal: controller.signal,
  listenMinutes: listenMinutes(),
  host: actionsHost(),
  ...(agentUser ? { agentUser } : {}),
  ...(planUser ? { planUser } : {}),
  // A workflow passes an unset input as empty: no shorter limit.
  ...(Number(process.env.FACTORY_AGENT_MINUTES)
    ? { agentMinutes: Number(process.env.FACTORY_AGENT_MINUTES) }
    : {}),
  // The poll schedule (Q287); a fixed wait in its place, as tests set it, or 0 for none.
  ...(process.env.FACTORY_POLL_STEPS ? { pollSteps: process.env.FACTORY_POLL_STEPS } : {}),
  ...(pollMs("FACTORY_POLL_MS") === undefined ? {} : { pollMs: pollMs("FACTORY_POLL_MS") }),
  // How long a plan beside a working task gets: tests set it short.
  ...(pollMs("FACTORY_BESIDE_MS") === undefined ? {} : { besideMs: pollMs("FACTORY_BESIDE_MS") }),
});
// A stopped agent the run went on without would keep the process alive: the job's end ends it.
process.exit(end?.kind === "failed" ? 1 : 0);
