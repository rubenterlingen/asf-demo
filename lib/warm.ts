// The warm window (Q222): after a normal end, a stop, or a limit's needs-human, the run listens on
// for a while (lib/listen.ts), and the first new input on its subjects wakes it for its next task,
// which the runner then does (lib/runner.ts).
import { notesTaken, settleRun, wakeRun } from "./base.ts";
import type { Listener, Watched } from "./listen.ts";
import { jobEndsAt, watched, type Ears, type RunnerContext } from "./runner-context.ts";
import { inputStep } from "./runs.ts";
import { writeState, type RunState } from "./state.ts";
import { subjectName } from "./subject.ts";

/**
 * The warm window (Q222): after a normal end, a stop, or a limit's needs-human, the run shows as
 * ended (settleRun), agent:working off and no working comment, and listens on for `listenMinutes`, never
 * past the job's time. The first new input on its subjects wakes it: true, with its next step
 * current. False when the window closes on nothing, or the run can't take the input, as past its
 * time; the input then waits for a run of its own.
 */
export async function listenOn(ctx: RunnerContext, state: RunState, ears: Ears): Promise<boolean> {
  if (state.end?.kind !== "done" && state.end?.kind !== "limit" && state.end?.kind !== "stopped")
    return false;
  const minutes = ctx.listenMinutes ?? 0;
  const closesAt = Math.min(Date.now() + minutes * 60_000, jobEndsAt(state));
  if (!minutes || ctx.pollMs === 0 || closesAt <= Date.now() || ctx.signal.aborted) return false;
  let fresh: RunnerContext;
  try {
    const { gh, trackers } = await ctx.connect();
    fresh = { ...ctx, gh, trackers };
    for (const error of await settleRun(fresh, ctx.run, state, ctx.host)) console.error(error);
    await writeState(ctx.stateFile, state);
    const subjects = await watched(fresh, state);
    // What came after the last task read its subject is new, on a PR the run opened as on its own.
    await ears.listener.prime(subjects, fresh.trackers, ears.readAt);
    console.log(`Listening for new input until ${new Date(closesAt).toISOString()}.`);
    const on = await firstInput(fresh, ears.listener, subjects, closesAt - Date.now());
    if (!on) return false;
    const next = inputStep(on, Date.now() - state.startedAt);
    if (!("step" in next)) {
      const why = "limit" in next ? `: ${next.limit}` : "";
      console.log(`New input on ${subjectName(on.ref.key)} waits for a run of its own${why}.`);
      return false;
    }
    // A plan woken at a limit gets what the run left in the pause (L3): the notes come off the
    // pause's note, so a second limit's notes don't stand in for them unread.
    if (state.end.kind === "limit" && state.checklist.notes) {
      next.step.note = [state.checklist.notes, next.step.note].filter(Boolean).join("\n\n");
      await notesTaken(fresh, ctx.run, state, state.end.why);
      delete state.checklist.notes;
    }
    delete state.end;
    state.woke = state.done.length;
    state.current = next.step;
    state.checklist.steps.push({ task: next.step.task, key: next.step.subject.key });
    await wakeRun(fresh, ctx.run, state);
    await writeState(ctx.stateFile, state);
    return true;
  } catch (error) {
    console.error("Listening after the run failed:", error);
    return false;
  }
}

/** The subject of the first new input on `subjects` within `ms`, or undefined. */
async function firstInput(
  ctx: RunnerContext,
  listener: Listener,
  subjects: Watched[],
  ms: number,
): Promise<Watched | undefined> {
  let heard: (on: Watched | undefined) => void = () => undefined;
  const first = new Promise<Watched | undefined>((done) => (heard = done));
  const listening = listener.watch({
    subjects,
    trackers: ctx.trackers,
    ...(ctx.pollMs ? { intervalMs: ctx.pollMs } : {}),
    hear: (on) => {
      heard(on);
      return Promise.resolve(false);
    },
  });
  const timer = setTimeout(() => {
    heard(undefined);
  }, ms);
  const cancelled = () => {
    heard(undefined);
  };
  ctx.signal.addEventListener("abort", cancelled);
  try {
    return await first;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancelled);
    await listening.stop();
  }
}
