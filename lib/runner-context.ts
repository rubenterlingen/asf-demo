// What the runner's modules share about a run: its files and context, what it listens with across
// its tasks, and a few readings of it, as its tools, its agent and its listening need them. The
// runner (lib/runner.ts) does the tasks; a plan beside one (lib/beside.ts), a stop (lib/stop.ts),
// the task's agent (lib/task-agent.ts) and the warm window (lib/warm.ts) work on this.
import { join } from "node:path";
import type { AgentName, Effort, RunAs } from "./agent.ts";
import { asAgent, asAgentUser, type AgentUser } from "./agent-user.ts";
import type { ConversationEntry } from "./conversation.ts";
import type { SetAside } from "./deliver.ts";
import type { FactoryRepo, GitHub, Permissions } from "./github.ts";
import { parsePollSteps, POLL_STEPS, type Listener, type Watched } from "./listen.ts";
import type { Host } from "./queue.ts";
import { JOB_MINUTES, type Next, type Step } from "./runs.ts";
import type { BaseContext, Run, RunState } from "./state.ts";
import { isFactoryPr } from "./tasks.ts";
import type { RunScope } from "./tools/scope.ts";
import type { Trackers } from "./trackers.ts";

/**
 * The files of a run on its runner: the runner's own, in `temp` and its clone `repo`, per task a
 * journal of its writes and a mark of a failed write; in the agent's folder `agent` what the
 * agent works in and reads: its checkout, the MCP config and each task's inputs; and in `plan`
 * what a plan beside a working task works in and reads, which the agent can't reach.
 */
export type RunFiles = {
  repo: string;
  agent: string;
  checkout: string;
  stateFile: string;
  logFile: string;
  mcpConfig: string;
  /** The folder of a plan beside a working task: its copies, and its home when it has its own user. */
  plan: string;
  /** The runner's own folder, which the agent's user can't reach. */
  temp: string;
};

export type RunnerContext = BaseContext & {
  run: Run;
  files: RunFiles;
  /** Where the factory's runs are, and their logs; and the factory's own repo, owner/name. */
  runs: FactoryRepo;
  own: string;
  /** The agent, its model and effort, and the effort of a plan beside a working task (Q275): plan's own by default. */
  agent: { agent: AgentName; model: string; effort: Effort; besideEffort?: Effort };
  apiUrl: string;
  serverUrl: string;
  /** The asf-demo checkout: the prompts. */
  factoryRoot: string;
  home: string;
  /** A fresh installation token for `repo` with only `permissions`. */
  mint: (repo: string, permissions: Permissions) => Promise<string>;
  /**
   * The App's client, its full token and the ticket trackers, fresh: a run outlasts an
   * installation token's hour, so each task gets its own.
   */
  connect: () => Promise<{ gh: GitHub; token: string; trackers: Trackers }>;
  /** The secrets the runner holds, which no commit it pushes may hold. */
  secrets: string[];
  /** The environment a target's `factory:setup` gets, before its secrets come off. */
  env: NodeJS.ProcessEnv;
  /** Stops the task at work, as a cancelled job does. */
  signal: AbortSignal;
  /** A shorter time limit for every task, in minutes, as for a quick check; none by default. */
  agentMinutes?: number;
  /** The poll schedule, as FACTORY_POLL_STEPS writes it (Q287): POLL_STEPS by default. */
  pollSteps?: string;
  /** A fixed wait between a working task's reads, in ms, in place of the schedule, as a test's; 0 for never. */
  pollMs?: number;
  /** How long a plan beside a working task gets, in ms: BESIDE's 10 minutes by default. */
  besideMs?: number;
  /** How long the run listens after it ends, in minutes, reset by each new input: 0 for never. */
  listenMinutes?: number;
  /** Starts the runs a hand-off asks for on other subjects, as the run settles (Q267); none, none start there. */
  host?: Host;
  /** The agent's own OS user; none runs the agent as the runner. */
  agentUser?: AgentUser;
  /** The own OS user of a plan beside a working task; none runs it as the agent's, or the runner. */
  planUser?: AgentUser;
};

/**
 * A person's entry the run heard while a task worked, on its subject; and how many plans beside a
 * task took it and answered nothing, which timed out or failed: after two, the boundary's plan takes it.
 */
export type Entry = { on: Watched; entry: ConversationEntry; misses?: number };

/**
 * A plan beside the last task that redirected or stopped the run (Q272): the latest entry it
 * answered, its instruction for implement, what it stopped, and where the stopped task's work went.
 */
export type Heard = {
  on: Watched;
  entry: ConversationEntry;
  direction: "redirect_implement" | "stop";
  instruction?: string;
  stopped?: Step;
  /** Where the stopped task's work went. */
  aside?: SetAside;
};

/**
 * What the run listens with across its tasks: the redirect or stop a plan beside the last task
 * made; when the last task read its subject, as what came after that no task has read; the
 * entries no plan took yet, which the next plan beside, or the boundary's, takes (Q274); the
 * notes plans beside the last task left for the next (carry_on); and the plan beside the task at
 * work, while it works.
 */
export type Ears = {
  listener: Listener;
  heard?: Heard;
  readAt?: string;
  queue: Entry[];
  notes: { on: Watched; note: string }[];
  beside?: Promise<void>;
  /** What comes after the plan that went before it for input left at a boundary. */
  then?: Next;
};

/** When the job's time is up, in ms: the run's tasks and its listening end there, so End gets the rest. */
export const jobEndsAt = (state: RunState) => state.startedAt + JOB_MINUTES * 60_000;

/** How a CLI runs as the agent's own user, if it has one. */
export const runAs = (ctx: RunnerContext): RunAs | undefined =>
  ctx.agentUser ? asAgentUser(ctx.agentUser, ctx.home) : undefined;

/** How the runner runs a command as the agent: as its own user, if it has one. */
export const asTheAgent = (ctx: RunnerContext) => asAgent(ctx.agentUser, ctx.home);

/** The subjects a working task listens to: the run's own, and on a ticket, its open PRs. */
export async function watched(ctx: RunnerContext, state: RunState): Promise<Watched[]> {
  const { subject } = ctx.run;
  const list: Watched[] = [{ ref: subject, kind: state.kind }];
  if (state.kind !== "ticket") return list;
  try {
    for (const pull of await ctx.gh.pullsFrom(subject.repo, state.branch)) {
      // A person's PR from the branch is theirs, in a queue of its own (L2): its run answers it.
      if (pull.open && isFactoryPr(pull, ctx.appLogin))
        list.push({ ref: { repo: subject.repo, key: String(pull.number) }, kind: "pr" });
    }
  } catch (error) {
    console.error("Listening to the ticket's PRs failed:", error);
  }
  return list;
}

/** What the run as a whole knows, as a task's tools get it. */
export const runScope = (ctx: RunnerContext, state: RunState, first: boolean): RunScope => ({
  subject: ctx.run.subject,
  first,
  done: state.done.map((d) => ({
    task: d.task,
    key: d.subject.key,
    ...(d.pushed ? { pushed: true } : {}),
    ...(d.stopped ? { stopped: true } : {}),
  })),
  retroTickets: state.retroTickets,
});

/**
 * A task's own files, by its place in the run: its journal and its failure mark, which only the
 * tool server writes, in the runner's own folder; its inputs, which the agent reads, in the agent's.
 */
export const taskFiles = (files: RunFiles, index: number) => {
  const dir = join(files.temp, "factory-tasks", `task-${String(index)}`);
  return {
    dir,
    journal: join(dir, "factory-tools-journal.jsonl"),
    failed: join(dir, "factory-tools-failed"),
    inputs: join(files.agent, `inputs-${String(index)}`),
  };
};

/** The run's poll schedule: FACTORY_POLL_STEPS's, or the default when it's unset or not one. */
export function pollSteps(ctx: RunnerContext) {
  try {
    return parsePollSteps(ctx.pollSteps ?? POLL_STEPS);
  } catch (error) {
    console.error(`FACTORY_POLL_STEPS: ${String(error)} The default ${POLL_STEPS} holds.`);
    return parsePollSteps(POLL_STEPS);
  }
}
