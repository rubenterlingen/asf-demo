// A plan beside a working task (Q272, Q274, Q286): while implement or review works, the runner
// listens (lib/listen.ts), and new input starts a plan beside it, one at a time, in a throwaway
// copy and as its own OS user where the job has one. It answers and directs the run: carry on,
// redirect implement, or stop, which stops the task (lib/stop.ts). One that answers nothing gives
// its input back: the next plan beside takes it, and after a second miss the boundary's plan.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TaskOutcome } from "./agent.ts";
import { runTask } from "./agent.ts";
import { asAgent, asAgentUser, runAsAgent, seenBy, shareWithAgentUser, stopAgentUser } from "./agent-user.ts";
import { READ_MARGIN_MS, showWorking, taskTag } from "./base.ts";
import { renderConversation } from "./conversation.ts";
import type { Listener, Watched } from "./listen.ts";
import {
  jobEndsAt,
  runScope,
  type Ears,
  type Entry,
  type RunFiles,
  type RunnerContext,
} from "./runner-context.ts";
import { sameSubject, stepName, type Step } from "./runs.ts";
import { runName, type RunState } from "./state.ts";
import { entryName, GRACE_MS } from "./stop.ts";
import { repoPath, subjectName } from "./subject.ts";
import { BESIDE, limitsOf, modelOf, promptOf, workingText } from "./tasks.ts";
import { TOOLS_TOKEN, writeMcpConfig } from "./tools/config.ts";
import { taskTools, type ToolHost } from "./tools/server.ts";
import { directionOf, readJournal, type Direction } from "./tools/journal.ts";
import type { ToolScope } from "./tools/scope.ts";
import { writeAgentHome, snapshotCheckout } from "./workspace.ts";
import { element, escapeText } from "./xml.ts";

/** How many plans beside a task may miss an entry before it waits for the boundary's. */
const MISSES = 2;

/** The home of a plan beside a working task with a user of its own: in its own folder. */
export const planHome = (files: Pick<RunFiles, "plan">): string => join(files.plan, "home");

/**
 * The plan beside `step` (Q272, Q286), on the subject of `taken`, the entries it answers: its own
 * bearer and scope, whose writes are reply, write_plan and direct_run; as its own OS user where
 * the job has one, with its own home, which the working agent can't reach, nor it the agent's
 * folder; in a throwaway copy of `from.commit`, the working task's start, made from the runner's
 * own clone, in a folder of its own, and deleted after. At most BESIDE's minutes, inside the job's,
 * the copy among them; once they're up, its user's processes end at once. What it decided with
 * direct_run, and whether it replied, before its time ran out or not; none when it failed before
 * it ran.
 */
async function planBeside(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  taken: Entry[],
  tools: ToolHost,
  listener: Listener,
  from: { commit: string; token: string },
): Promise<{ direction?: Direction; replied: boolean } | undefined> {
  const { run, files } = ctx;
  const on = taken[0]?.on;
  if (!on) return undefined;
  const user = ctx.planUser;
  const home = user ? planHome(files) : ctx.home;
  const as = asAgent(user, home);
  const ms = Math.min(ctx.besideMs ?? BESIDE.minutes * 60_000, Math.max(0, jobEndsAt(state) - Date.now()));
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ms)]);
  const stop = async () => {
    if (!user) return;
    try {
      await stopAgentUser(user);
    } catch (error) {
      console.error("Stopping the plan's processes failed:", error);
    }
  };
  // Its time is up: its processes end at once.
  const stopNow = () => void stop();
  signal.addEventListener("abort", stopNow);
  await mkdir(files.plan, { recursive: true });
  await mkdir(join(files.temp, "factory-tasks"), { recursive: true });
  // Its journal and failure mark, in the runner's own folder: only the tool server writes them.
  const own = await mkdtemp(join(files.temp, "factory-tasks", "beside-"));
  const dir = await mkdtemp(join(files.plan, "plan-beside-"));
  const journal = join(own, "factory-tools-journal.jsonl");
  const checkout = join(dir, "checkout");
  const mcpConfig = join(dir, "factory-mcp.json");
  try {
    if (user) {
      // Shared once, when made: its default ACL lets both users into what a plan adds later, which
      // the runner can't share again, as the plan's user owns it.
      if (!existsSync(home)) {
        await mkdir(home, { recursive: true });
        await writeAgentHome(home, ctx.factoryRoot, seenBy(user, ctx.factoryRoot));
        await shareWithAgentUser(user, [home]);
      }
      await shareWithAgentUser(user, [dir]);
    }
    await snapshotCheckout(
      { repo: files.repo, serverUrl: ctx.serverUrl, token: from.token },
      from.commit,
      as,
      checkout,
      signal,
    );
    const view = await ctx.trackers.of(on.ref).read(on.ref);
    const startedAt = new Date(Date.parse(view.readAt) - READ_MARGIN_MS).toISOString();
    const toolsToken = await ctx.mint(repoPath(on.ref.repo), TOOLS_TOKEN);
    const scope: ToolScope = {
      task: "plan",
      beside: { task: step.task, key: step.subject.key },
      run: runScope(ctx, state, false),
      runName: runName(run),
      subject: on.ref,
      apiUrl: ctx.apiUrl,
      serverUrl: ctx.serverUrl,
      replyTag: taskTag(run, "plan", startedAt, null),
      branch: state.branch,
      app: ctx.appLogin,
      runLog: files.logFile,
      journal,
      failFile: join(own, "factory-tools-failed"),
    };
    const secrets = [toolsToken, ...ctx.secrets];
    const onReply = () => {
      listener.restart();
    };
    const bearer = tools.serve(
      taskTools({ scope, token: toolsToken, runs: ctx.runs, secrets, env: ctx.env, onReply }),
      "beside",
    );
    // In its own folder, which only its user reaches: the working agent can't read its bearer.
    await writeMcpConfig(mcpConfig, ctx.agent.agent, { url: tools.url, bearer: bearer ?? "" });
    if (user) await shareWithAgentUser(user, [mcpConfig]);
    signal.throwIfAborted();
    // An agent that doesn't stop is left behind: its bearer goes, and stop ends it.
    const left = new Promise<TaskOutcome>((done) => {
      signal.addEventListener("abort", () => {
        setTimeout(() => {
          done({ result: "cancelled", resumed: false });
        }, GRACE_MS).unref();
      });
    });
    const outcome = await Promise.race([
      left,
      runTask({
        agent: ctx.agent.agent,
        effort: ctx.agent.effort,
        model: modelOf(ctx.agent.models, "plan"),
        name: "plan",
        promptFile: resolve(ctx.factoryRoot, "runner/tasks", promptOf("plan", on.kind, true)),
        promptArgs: {
          REPO: repoPath(on.ref.repo),
          NUMBER: on.ref.key,
          SUBJECT: subjectName(on.ref.key),
          KIND: on.kind,
          WORKING: stepName(step, run.subject),
          ENTRIES: taken
            .map(({ entry }) =>
              element(
                "entry",
                { kind: entry.kind, author: entry.author, url: entry.url },
                escapeText(entry.body),
              ),
            )
            .join("\n"),
          CONVERSATION: renderConversation(view.conversation, view.kind, on.ref.key),
        },
        maxIterations: limitsOf("plan").iterations,
        checkout,
        logFile: files.logFile,
        mcpConfig,
        home,
        signal,
        ...(user ? { as: asAgentUser(user, home) } : {}),
      }),
    ]);
    if (outcome.result !== "success")
      console.error(`The plan beside ${step.task} ended as ${outcome.result}: the run carries on.`);
    // What it did before its time ran out, or it failed, counts.
    const direction = directionOf(journal);
    return {
      replied: readJournal(journal).some((d) => d.tool === "reply"),
      ...(direction ? { direction } : {}),
    };
  } finally {
    tools.serve(undefined, "beside");
    signal.removeEventListener("abort", stopNow);
    await stop();
    // Nothing it wrote is kept (Q286): its copy, its user's, goes as its user; the rest as the runner.
    // None when it failed before its copy was made.
    if (existsSync(checkout))
      await runAsAgent(as, "rm", ["-rf", checkout], dir).catch((error: unknown) => {
        console.error("Deleting the plan's copy failed:", error);
      });
    await rm(dir, { recursive: true, force: true });
    await rm(own, { recursive: true, force: true });
  }
}

/**
 * Takes a plan's decision on `taken`, the entries it answered while `step` worked: the checklist's
 * line for it (Q276); a note for the next task; or a redirect or a stop, which stops the task. None
 * is carry_on. A stop wins over a redirect.
 */
async function decide(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  ears: Ears,
  interrupt: AbortController,
  taken: Entry[],
  direction: Direction = { directed: "carry_on" },
  replied = false,
): Promise<void> {
  const last = taken.at(-1);
  if (!last) return;
  const what =
    direction.directed === "carry_on"
      ? direction.note
        ? `after this ${step.task}`
        : replied
          ? "answered"
          : "carried on"
      : direction.directed === "stop"
        ? "stopped"
        : "redirected implement";
  console.log(`The plan beside ${step.task}: ${what}.`);
  (state.checklist.heard ??= []).push(`${taken.map((e) => entryName(e.entry)).join(", ")}: ${what}`);
  await showWorking(ctx, ctx.run, state, workingText(step.task));
  if (direction.directed === "carry_on") {
    if (direction.note) ears.notes.push({ on: last.on, note: direction.note });
    return;
  }
  if (direction.directed === "stop" || !ears.heard) {
    ears.heard = {
      on: last.on,
      entry: last.entry,
      direction: direction.directed,
      ...(direction.directed === "redirect_implement" ? { instruction: direction.instruction } : {}),
    };
  }
  // Through the abort of its Sandcastle run; past a grace period, runAgent goes on without an agent
  // that didn't exit, and stopAgent kills it.
  if (!interrupt.signal.aborted)
    interrupt.abort(new Error(`A plan's ${direction.directed} stopped the task.`));
}

/**
 * Listens to `subjects` while `step` works, on the run's tool server `tools`: each person's new
 * entry waits in the run's queue; after each poll, a plan beside implement or review takes those
 * on one subject (Q272, Q274), one plan at a time, in a copy of `from.commit`, and its decision
 * may stop the task through `interrupt` (decide). Beside any other task, and once the task is
 * over, they wait for the boundary. Returns how to end the listening once the task is over: no
 * plan starts after, and the one at work decides, within its own time, before the boundary.
 */
export function hearBeside(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  ears: Ears,
  tools: ToolHost,
  interrupt: AbortController,
  subjects: Watched[],
  from: { commit: string; token: string },
): () => Promise<void> {
  let over = false;
  const pump = (): void => {
    const open = (e: Entry) => (e.misses ?? 0) < MISSES;
    const first = ears.queue.find(open);
    if (over || ears.beside || !first || interrupt.signal.aborted) return;
    if (!BESIDE.beside.includes(step.task)) return;
    const taken = ears.queue.filter((e) => open(e) && sameSubject(e.on.ref, first.on.ref));
    ears.queue = ears.queue.filter((e) => !taken.includes(e));
    ears.beside = (async () => {
      const heard = await planBeside(ctx, state, step, taken, tools, ears.listener, from).catch(
        (error: unknown) => {
          console.error("The plan beside the task failed:", error);
          return undefined;
        },
      );
      // A plan that neither replied nor directed the run answered nothing: its entries go back to
      // the queue, for the next plan beside or the boundary's.
      if (!heard?.replied && !heard?.direction) {
        console.error(`The plan beside ${step.task} answered nothing: its input waits for the next plan.`);
        ears.queue.unshift(...taken.map((e) => ({ ...e, misses: (e.misses ?? 0) + 1 })));
        return;
      }
      await decide(ctx, state, step, ears, interrupt, taken, heard.direction, heard.replied);
    })()
      .catch((error: unknown) => {
        console.error("Taking the plan's decision failed:", error);
      })
      .finally(() => {
        delete ears.beside;
        pump();
      });
  };
  const listening =
    ctx.pollMs !== 0
      ? ears.listener.watch({
          subjects,
          trackers: ctx.trackers,
          ...(ctx.pollMs ? { intervalMs: ctx.pollMs } : {}),
          hear: (on, entry) => {
            console.log(`Heard ${entry.url}.`);
            ears.queue.push({ on, entry });
            return Promise.resolve(true);
          },
          polled: pump,
        })
      : undefined;
  return async () => {
    over = true;
    await listening?.stop();
    // A plan beside the task decides, within its own time, before the boundary.
    while (ears.beside) await ears.beside;
  };
}
