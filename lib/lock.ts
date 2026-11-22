// A lock per subject, in Upstash Redis through its REST API, so the events for one ticket or PR are
// routed one after the other. Node's own fetch only: the receiver and the end step both use it.
import { randomUUID } from "node:crypto";

/** Upstash's REST endpoint and its token. */
export type Redis = { url: string; token: string };

/**
 * Redis from the environment: Upstash's own names, or the ones the Vercel Marketplace sets
 * (`KV_REST_API_*`).
 */
export function redisFromEnv(env: NodeJS.ProcessEnv = process.env): Redis {
  const url = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
  if (!url) throw new Error("UPSTASH_REDIS_REST_URL is not set.");
  if (!token) throw new Error("UPSTASH_REDIS_REST_TOKEN is not set.");
  return { url, token };
}

async function command(redis: Redis, ...words: string[]): Promise<unknown> {
  const response = await fetch(redis.url, {
    method: "POST",
    headers: { authorization: `Bearer ${redis.token}`, "content-type": "application/json" },
    body: JSON.stringify(words),
  });
  const answer = (await response.json()) as { result?: unknown; error?: string };
  if (!response.ok || answer.error) {
    throw new Error(`Redis ${words[0] ?? ""}: ${String(response.status)} ${answer.error ?? ""}`);
  }
  return answer.result;
}

/** Deletes the key only while `owner` holds it: a lock that expired and was taken since stays. */
const RELEASE =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export class LockTimeout extends Error {}

export type LockOptions = {
  /** How long a holder keeps the lock at most, should it never release it. */
  holdMs?: number;
  /** How long to keep trying for a lock someone else holds. */
  waitMs?: number;
  /** How long between two tries. */
  pollMs?: number;
};

/**
 * Runs `work` while holding `key`, and releases it after. Throws LockTimeout when another holder
 * kept it for all of `waitMs`.
 */
export async function withLock<T>(
  redis: Redis,
  key: string,
  work: () => Promise<T>,
  { holdMs = 30_000, waitMs = 60_000, pollMs = 250 }: LockOptions = {},
): Promise<T> {
  const owner = randomUUID();
  const giveUpAt = Date.now() + waitMs;
  while ((await command(redis, "SET", key, owner, "NX", "PX", String(holdMs))) !== "OK") {
    if (Date.now() >= giveUpAt) throw new LockTimeout(`${key} stayed locked for ${String(waitMs / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  try {
    return await work();
  } finally {
    // A release that fails leaves the lock to expire: the work is done either way.
    await command(redis, "EVAL", RELEASE, "1", key, owner).catch((error: unknown) => {
      console.error(`Releasing ${key} failed:`, error);
    });
  }
}
