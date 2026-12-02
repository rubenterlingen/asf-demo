// The labels the factory itself sets and reads, beside the task labels (lib/tasks.ts labelOf).

/** The subject waits for a human: the App's own events start nothing on it. */
export const NEEDS_HUMAN = "needs-human";

/** A run is at work on the subject: it shows people, and the router never reads it. */
export const WORKING = "agent:working";

/** On a PR, closed or open: it gets a retro when it closes, whatever went wrong or didn't. */
export const RETRO = "agent:retro";

/** On a PR, or a ticket it closes: a check's throwaway, which gets no retro when it closes. */
export const THROWAWAY = "throwaway";

/** On a retro ticket, beside `agent`: a retro's proposal. */
export const RETRO_TICKET = "retro";
