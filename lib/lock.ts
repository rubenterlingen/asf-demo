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

/** Redis didn't answer, or answered with an error: the lock can't be had either way. */
export class RedisError extends Error {}

async function command(redis: Redis, ...words: string[]): Promise<unknown> {
  const what = `Redis ${words[0] ?? ""}`;
  let response: Response;
  try {
    response = await fetch(redis.url, {
      method: "POST",
      headers: { authorization: `Bearer ${redis.token}`, "content-type": "application/json" },
      body: JSON.stringify(words),
    });
  } catch (error) {
    throw new RedisError(`${what}: ${String(error)}`);
  }
  if (!response.ok) throw new RedisError(`${what}: ${String(response.status)} ${await response.text()}`);
  const answer = (await response.json()) as { result?: unknown; error?: string };
  if (answer.error) throw new RedisError(`${what}: ${answer.error}`);
  return answer.result;
}

/** Scripts that act on KEYS[1] only while `owner`, ARGV[1], holds it: an expired lock taken since stays. */
const IF_OWNER = 'if redis.call("get", KEYS[1]) == ARGV[1] then return ';
const RELEASE = `${IF_OWNER}redis.call("del", KEYS[1]) else return 0 end`;
const RENEW = `${IF_OWNER}redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export class LockTimeout extends Error {}

/** How long a holder keeps the lock unless it renews it: a holder that crashed frees it this fast. */
const HOLD_MS = 30_000;
/** How often a holder renews it, well inside HOLD_MS. */
const RENEW_MS = 10_000;
/** How long an event waits for a lock someone else holds. */
export const WAIT_MS = 60_000;
const POLL_MS = 250;

/**
 * Runs `work` while holding `key`, renewing it as the work goes on, and releases it after. Throws
 * LockTimeout when another holder kept it for all of WAIT_MS, and RedisError, before `work`
 * starts, when Redis fails.
 */
export async function withLock<T>(redis: Redis, key: string, work: () => Promise<T>): Promise<T> {
  const owner = randomUUID();
  const giveUpAt = Date.now() + WAIT_MS;
  while ((await command(redis, "SET", key, owner, "NX", "PX", String(HOLD_MS))) !== "OK") {
    if (Date.now() >= giveUpAt) throw new LockTimeout(`${key} stayed locked for ${String(WAIT_MS / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  // A renewal that fails leaves the lock to expire early: the work goes on.
  const renewal = setInterval(() => {
    command(redis, "EVAL", RENEW, "1", key, owner, String(HOLD_MS)).catch((error: unknown) => {
      console.error(`Renewing ${key} failed:`, error);
    });
  }, RENEW_MS);
  try {
    return await work();
  } finally {
    clearInterval(renewal);
    // A release that fails leaves the lock to expire: the work is done either way.
    await command(redis, "EVAL", RELEASE, "1", key, owner).catch((error: unknown) => {
      console.error(`Releasing ${key} failed:`, error);
    });
  }
}
