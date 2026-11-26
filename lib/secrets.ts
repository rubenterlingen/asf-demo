// The secret scan: what a write of the agent's, or a push of its commits, must never hold. The
// run's own secret values, and the shapes of the tokens it may come across. Node's own modules only.

/** The shapes of the tokens a write must never hold: GitHub's, a fine-grained PAT, Anthropic's. */
const TOKEN_SHAPE = /(github_pat_|ghs_|sk-ant-)[A-Za-z0-9_-]{10,}/;

/** The shortest secret value the scan looks for: a shorter one would match ordinary words. */
const MIN_SECRET = 5;

/** Every string in a call's arguments, however deep. */
export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** What of a secret `text` holds, as a refusal names it without the secret; undefined when none. */
export function findSecret(text: string, secrets: readonly string[]): string | undefined {
  if (secrets.some((secret) => secret.length >= MIN_SECRET && text.includes(secret))) {
    return "one of the run's secret values";
  }
  const prefix = TOKEN_SHAPE.exec(text)?.[1];
  return prefix === undefined ? undefined : `a token (${prefix}…)`;
}

/** `text` with every secret value and token shape in it masked, for the run log. */
export const masked = (text: string, secrets: readonly string[]): string =>
  secrets
    .filter((secret) => secret.length >= MIN_SECRET)
    .reduce((out, secret) => out.replaceAll(secret, "***"), text)
    .replace(new RegExp(TOKEN_SHAPE.source, "g"), "***");
