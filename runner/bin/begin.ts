// Before the agents: the routing step, then, when it picked a first task, the workspace, the
// working comment and agent:working. The runner (runner/run.ts) does the tasks after the install.
import { beginRun } from "../../lib/base.ts";
import { runName } from "../../lib/state.ts";
import {
  actionsHost,
  agentHome,
  agentUser,
  connectFromEnv,
  FACTORY_ROOT,
  jobStarted,
  mask,
  mintToken,
  readRun,
  readTrigger,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { prepare } from "../../lib/workspace.ts";
import { seenBy } from "../../lib/agent-user.ts";

const run = readRun();
const { checkout, repo, stateFile } = stepFiles();
const user = agentUser();
// Begin and End work with the App's full token. The agent's git credential only reads the repo;
// everything else it does goes through each task's factory tool server.
const { gh, token, login } = await connectFromEnv(run);
const trackers = connectTrackers(gh);
const trigger = readTrigger(run, login);
const queue = process.env.FACTORY_QUEUE;
if (!trigger) {
  console.log(`Ignored: ${process.env.GITHUB_EVENT_NAME ?? "the trigger"} isn't about a ticket or PR.`);
} else {
  const line = await beginRun(
    run,
    trigger,
    // The queue the run waited in, which the routing step routed too (runner/bin/route.ts).
    {
      gh,
      trackers,
      appLogin: login,
      stateFile,
      markWriter: runName(run),
      host: actionsHost(),
      ...(queue ? { queue } : {}),
    },
    async (step, view) => {
      const agentToken = await mintToken(repoPath(step.subject.repo), { contents: "read" });
      mask(agentToken);
      const { branch } = await prepare({
        task: step.task,
        subject: step.subject,
        kind: view.kind,
        headRef: view.headRef,
        serverUrl: required("GITHUB_SERVER_URL"),
        token,
        agentToken,
        app: { login, id: await gh.userId(login) },
        repo,
        checkout,
        home: agentHome(),
        factoryRoot: FACTORY_ROOT,
        factoryView: seenBy(user, FACTORY_ROOT),
      });
      console.log(`${describeSubject(run.subject)}, branch ${branch}.`);
      return branch;
    },
    jobStarted(),
  );
  console.log(line);
}
await gh.revokeToken();
