// How a run stops what it does: a task's agent, ended with every process of its user once its task
// is over, or past its grace period; a task a plan beside it stopped (Q272), its work set aside on
// the run's `-wip` branch (Q219); what a redirect tells implement; and the run's reply to a stop.
import { stopAgentUser } from "./agent-user.ts";
import { checklistOf, endTask, READ_MARGIN_MS, showWorking, taskTag } from "./base.ts";
import type { ConversationEntry } from "./conversation.ts";
import { setAsideStoppedWork, type Push, type SetAside } from "./deliver.ts";
import type { Heard, RunnerContext } from "./runner-context.ts";
import { stepName, type Step } from "./runs.ts";
import type { RunState } from "./state.ts";

/** How long a stopped agent gets to exit before the run goes on without it. */
export const GRACE_MS = 2000;

/**
 * Ends every process of the agent's own user, after its task: a stopped agent that didn't exit by
 * the end of its grace period, and what any agent left running. Nothing without one.
 */
export async function stopAgent(ctx: RunnerContext): Promise<void> {
  if (!ctx.agentUser) return;
  try {
    await stopAgentUser(ctx.agentUser);
  } catch (error) {
    console.error("Stopping the agent's processes failed:", error);
  }
}

/** A person's entry as a working comment's line names it, a link with its time: "ruben's comment at 14:02 UTC". */
export function entryName(entry: ConversationEntry): string {
  const body = entry.kind === "ticket body" || entry.kind === "PR body";
  const what = body ? `edit of the ${entry.kind === "PR body" ? "PR" : "ticket"}` : entry.kind;
  // A body's time is when it was written; its edit is about now.
  const at = (body ? new Date() : new Date(entry.createdAt)).toISOString().slice(11, 16);
  return `[${entry.author}'s ${what}](${entry.url}) at ${at} UTC`;
}

/** Who stopped a task, and why, as its checklist line says. */
const stoppedNote = (heard: Heard): string =>
  `stopped by ${entryName(heard.entry)}, which ${heard.direction === "stop" ? "stopped the run" : "redirected it"}`;

/** What a redirect stopped, and the plan's instruction, as implement's prompt is told it. */
export function redirection(ctx: RunnerContext, heard: Heard, last: Step): string {
  const by = `${heard.entry.author} wrote ${heard.entry.url}`;
  const name = heard.stopped ? stepName(heard.stopped, ctx.run.subject) : "";
  const stopped = !heard.stopped
    ? `Nothing: ${stepName(last, ctx.run.subject)} had finished when ${by}.`
    : !heard.aside
      ? `${name}, which stopped before it finished, and pushed nothing, when ${by}.`
      : `${name}, which stopped before it finished when ${by}: ${asideText(heard.aside)}`;
  return `${stopped}\n\nThe instruction, from the plan that answered: ${heard.instruction ?? ""}`;
}

/** Where a stopped task's work went, as a sentence of a reply or a prompt. */
function asideText(aside: SetAside): string {
  if ("branch" in aside) return `its work so far is on the branch \`${aside.branch}\`.`;
  return `I couldn't push the stopped work: ${aside.why}.`;
}

/** Ends the run's work for a plan's stop: a reply where the person asked, saying where the run got to. */
export async function stopRun(ctx: RunnerContext, state: RunState, heard: Heard): Promise<void> {
  const { run } = ctx;
  const task = (heard.stopped ?? state.done.at(-1))?.task ?? "plan";
  // Its tag's start is the stop's time: it answers the stop, and what came before it; what a person
  // wrote after it no plan answered, and the warm window or a run of its own reads it.
  const at = Math.min(Date.now() - READ_MARGIN_MS, Date.parse(heard.entry.createdAt));
  const tag = taskTag(run, task, new Date(at).toISOString(), null);
  const name = heard.stopped ? stepName(heard.stopped, run.subject) : "";
  const aside = heard.aside;
  const wip = !aside
    ? ""
    : "branch" in aside
      ? ` ${name}'s work so far is on the branch \`${aside.branch}\`.`
      : ` I couldn't push ${name}'s stopped work: ${aside.why}.`;
  const body = `I've stopped, as ${heard.entry.author} asked.${wip} Where the run got to:\n\n${checklistOf(run, state)}\n\n${tag}`;
  await ctx.trackers.of(heard.on.ref).comment(heard.on.ref, body);
}

/**
 * Ends `step`, which a plan's redirect or stop stopped: its work set aside (setAsideStoppedWork), or,
 * on a PR that isn't the factory's, with no `work` to push, thrown away by `discard` (Q283); its
 * label off, and its checklist line says who stopped it. The run is done with it.
 */
export async function endStoppedTask(
  ctx: RunnerContext,
  state: RunState,
  step: Step,
  heard: Heard,
  work: Push | undefined,
  discard: () => Promise<void>,
): Promise<void> {
  const { run } = ctx;
  if (!work) await discard();
  const aside = work ? await setAsideStoppedWork(work) : undefined;
  if (aside) heard.aside = aside;
  await endTask(ctx, run, state, step);
  const stopped = state.checklist.steps[state.checklist.done - 1];
  if (stopped) Object.assign(stopped, { end: "stopped", note: stoppedNote(heard) });
  state.done.push({ ...step, stopped: true });
  heard.stopped = step;
  await showWorking(ctx, run, state, "Thinking…");
}
