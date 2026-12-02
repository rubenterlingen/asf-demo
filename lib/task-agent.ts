// A task's agent, as the runner runs it (lib/runner.ts): its CLI through Sandcastle (lib/agent.ts),
// within the task's own time and the job's, stopped by a cancelled job or a plan beside it, and
// left behind past a grace period (lib/stop.ts); carrying on the session of the same task's last
// run when it can (Q229).
import { resolve } from "node:path";
import { runTask } from "./agent.ts";
import { runAs, type RunnerContext } from "./runner-context.ts";
import { sameSubject, type Step } from "./runs.ts";
import type { Result, RunState } from "./state.ts";
import { GRACE_MS } from "./stop.ts";
import { limitsOf, modelOf, promptOf } from "./tasks.ts";

/**
 * The session `step` carries on (Q229): the same task's, on the same subject, when it is the run's
 * last and finished; a different task, or one a person stopped, starts afresh.
 */
export function resumable(state: RunState, step: Step): string | undefined {
  const last = state.done.at(-1);
  if (!last || last.stopped || last.task !== step.task || !sameSubject(last.subject, step.subject))
    return undefined;
  return last.session;
}

/**
 * Runs the task's agent, stopped by the job's cancellation, by `interrupt`, or at the end of the
 * task's own time, which ends inside the job's. A task's time ends inside the run's: it never starts
 * past it (lib/runs.ts nextStep). It carries on `resume`, the session of the same task's last run,
 * when given, and starts afresh when the CLI no longer has it. With the agent's session.
 */
export async function runAgent(
  ctx: RunnerContext,
  step: Step,
  kind: "ticket" | "pr",
  promptArgs: Record<string, string>,
  interrupt: AbortSignal,
  jobEndsAt: number,
  resume?: string,
): Promise<{ result: Result; session?: string }> {
  const own = limitsOf(step.task);
  const { iterations } = own;
  const minutes = Math.min(
    ctx.agentMinutes ?? own.minutes,
    own.minutes,
    Math.max(0, (jobEndsAt - Date.now()) / 60_000),
  );
  const controller = new AbortController();
  const outOfTime = new Error(`Ran out of its ${String(minutes)} minutes`);
  const timer = setTimeout(() => {
    controller.abort(outOfTime);
  }, minutes * 60_000);
  timer.unref();
  const stop = () => {
    controller.abort(ctx.signal.reason);
  };
  ctx.signal.addEventListener("abort", stop);
  const interrupted = () => {
    controller.abort(interrupt.reason);
  };
  interrupt.addEventListener("abort", interrupted);
  // Sandcastle waits for a stopped agent to exit by itself: past a grace period, the run goes on
  // without it, and stopAgent ends what's left.
  const given = new Promise<{ result: Result; message?: string; session?: string }>((done) => {
    controller.signal.addEventListener("abort", () => {
      setTimeout(() => {
        done({ result: "cancelled", message: "The agent didn't stop: left behind." });
      }, GRACE_MS).unref();
    });
  });
  const agent = (session?: string) =>
    runTask({
      agent: ctx.agent.agent,
      effort: ctx.agent.effort,
      model: modelOf(ctx.agent.models, step.task),
      name: step.task,
      promptFile: resolve(ctx.factoryRoot, "runner/tasks", promptOf(step.task, kind)),
      promptArgs,
      maxIterations: iterations,
      checkout: ctx.files.checkout,
      logFile: ctx.files.logFile,
      mcpConfig: ctx.files.mcpConfig,
      home: ctx.home,
      ...(session ? { resume: session } : {}),
      signal: controller.signal,
      ...(runAs(ctx) ? { as: runAs(ctx) } : {}),
    });
  // A resumed session gets one iteration, as Sandcastle resumes only a run's first: one that ends
  // it without the completion signal, or fails, is followed by a fresh start, with the task's own
  // iterations, in the same step, within its time. It is the same restart: the run's count of a
  // task's restarts (lib/runs.ts repeatLimit) is unchanged.
  const resumed = async () => {
    if (!resume) return agent();
    const outcome = await agent(resume);
    if (!outcome.resumed || outcome.result !== "failed" || controller.signal.aborted) return outcome;
    console.error(`${outcome.message ?? "The resumed session failed"}: ${step.task} starts afresh.`);
    return agent();
  };
  try {
    const { result, message, session } = await Promise.race([given, resumed()]);
    if (message) console.error(message);
    const kept = session ? { session } : {};
    if (result === "cancelled")
      return { result: controller.signal.reason === outOfTime ? "timeout" : "cancelled", ...kept };
    return { result, ...kept };
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", stop);
    interrupt.removeEventListener("abort", interrupted);
  }
}
