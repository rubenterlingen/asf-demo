// The labels the factory itself sets and reads, beside the task labels in lib/routes.ts.

/** The subject waits for a human: the App's own events start nothing on it. */
export const NEEDS_HUMAN = "needs-human";

/** A run that isn't interruptible is at work: input waits for it. */
export const WORKING = "agent:working";

/** Input waits for a run to end, which then sends it on to a comment response. */
export const INPUT_PENDING = "agent:input-pending";

/** On a PR, closed or open: it gets a retro when it closes, whatever went wrong or didn't. */
export const RETRO = "agent:retro";

/** On a PR, or a ticket it closes: a check's throwaway, which gets no retro when it closes. */
export const THROWAWAY = "throwaway";

/** On a retro ticket, beside `agent`: a retro's proposal. */
export const RETRO_TICKET = "retro";
